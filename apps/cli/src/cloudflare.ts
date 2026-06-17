// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import { loadConfig, runHttpMcpServer } from "@vynodea/server";

export type CloudflaredProtocol = "auto" | "http2" | "quic";

export interface CloudflareExposeOptions {
  quick?: boolean;
  hostname?: string;
  publicUrl?: string;
  localHost?: string;
  localPort?: number;
  bootstrapSecret?: string;
  authMode?: "central" | "local";
  centralIssuer?: string;
  centralJwksUri?: string;
  registerUrl?: string;
  connectorToken?: string;
  cloudflaredBin?: string;
  tunnelProtocol?: CloudflaredProtocol;
  logLevel?: string;
  noAutoupdate?: boolean;
  token?: string;
  tunnel?: string;
  credentialsFile?: string;
  configPath?: string;
  cwd?: string;
}

export interface ResolvedCloudflareExposeOptions {
  quick: boolean;
  hostname: string;
  publicUrl: string;
  localHost: string;
  localPort: number;
  localUrl: string;
  bootstrapSecret?: string;
  authMode: "central" | "local";
  centralIssuer?: string;
  centralJwksUri?: string;
  registerUrl?: string;
  connectorToken?: string;
  cloudflaredBin: string;
  tunnelProtocol?: CloudflaredProtocol;
  logLevel?: string;
  noAutoupdate: boolean;
  mode: "quick" | "token" | "generated-config" | "existing-config";
  token?: string;
  tunnel?: string;
  credentialsFile?: string;
  configPath?: string;
}

export interface CloudflareTunnelHandle {
  mode: ResolvedCloudflareExposeOptions["mode"];
  command: { bin: string; args: string[] };
  configPath?: string;
  publicUrl?: string;
  close(): Promise<void>;
  exited: Promise<void>;
}

export interface CloudflareExposeHandle {
  publicUrl: string;
  localUrl: string;
  runtime: { url: string; close(): Promise<void> };
  tunnel: CloudflareTunnelHandle;
  close(): Promise<void>;
}

export interface ProjectCloudflareBootstrapOptions {
  hostname: string;
  publicUrl?: string;
  bootstrapSecret?: string;
  authMode?: "central" | "local";
  centralIssuer?: string;
  centralJwksUri?: string;
  localHost?: string;
  localPort?: number;
  cloudflaredBin?: string;
  tunnelProtocol?: CloudflaredProtocol;
  logLevel?: string;
  noAutoupdate?: boolean;
  cwd?: string;
  tunnelName?: string;
  overwriteDns?: boolean;
}

export class ConnectorTokenRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectorTokenRejectedError";
  }
}

interface ProjectCloudflareMetadata {
  version: 1;
  hostname: string;
  publicUrl: string;
  tunnelName: string;
  tunnelId?: string;
  configPath: string;
  credentialsFile: string;
  certPath: string;
}

export function resolveCloudflareExposeOptions(input: CloudflareExposeOptions): ResolvedCloudflareExposeOptions {
  const quick = input.quick === true;
  const localHost = input.localHost ?? "127.0.0.1";
  const localPort = input.localPort ?? 3939;
  const localUrl = `http://${localHost}:${localPort}`;
  const publicUrl = quick
    ? normalizeQuickPublicUrl(input.publicUrl)
    : normalizePublicUrl(input.publicUrl ?? (input.hostname ? `https://${input.hostname}` : undefined));
  const hostname = quick ? new URL(publicUrl).hostname : input.hostname ?? new URL(publicUrl).hostname;
  const token = input.token?.trim();
  const tunnel = input.tunnel?.trim();
  const credentialsFile = input.credentialsFile?.trim();
  const configPath = input.configPath?.trim();
  const registerUrl = input.registerUrl ? normalizeOrigin(input.registerUrl) : undefined;
  const connectorToken = input.connectorToken?.trim();
  if (quick && (token || tunnel || credentialsFile || configPath || input.hostname)) {
    throw new Error("Cloudflare quick mode (--quick) cannot be combined with hostname, token, tunnel, credentials, or config options.");
  }
  if (quick) {
    const authMode = input.authMode ?? (registerUrl && connectorToken ? "central" : "local");
    if (authMode === "central") {
      if (publicUrl === "https://pending.trycloudflare.invalid") {
        throw new Error("Central quick mode requires --public-url, usually https://<slug>-rt.vynodea.dev from the Vynodea connection bundle.");
      }
      if (!registerUrl || !connectorToken) {
        throw new Error("Central quick mode requires --register and --connector-token so the quick tunnel target can be registered.");
      }
    }
    if (authMode === "local" && !input.bootstrapSecret) {
      throw new Error("Local authentication mode requires --bootstrap-secret.");
    }
    return {
      quick,
      hostname,
      publicUrl,
      localHost,
      localPort,
      localUrl,
      bootstrapSecret: input.bootstrapSecret,
      authMode,
      centralIssuer: input.centralIssuer,
      centralJwksUri: input.centralJwksUri,
      registerUrl,
      connectorToken,
      cloudflaredBin: input.cloudflaredBin ?? "cloudflared",
      tunnelProtocol: input.tunnelProtocol,
      logLevel: input.logLevel,
      noAutoupdate: input.noAutoupdate !== false,
      mode: "quick"
    };
  }
  const authMode = input.authMode ?? (token ? "central" : "local");
  if (authMode === "local" && !input.bootstrapSecret) {
    throw new Error("Local authentication mode requires --bootstrap-secret.");
  }
  if (token && (tunnel || credentialsFile || configPath)) {
    throw new Error("Choose either Cloudflare Tunnel token mode (--token) or a locally-managed tunnel configuration.");
  }
  if (configPath) {
    if (!tunnel) {
      throw new Error("Using an existing cloudflared config requires --tunnel so vynodea knows which tunnel replica to run.");
    }
    if (credentialsFile) {
      throw new Error("When --config-path is provided, credentials must come from that config file. Do not also pass --credentials-file.");
    }
  } else if (!token && !(tunnel && credentialsFile)) {
    throw new Error("Provide either --token, --config-path with --tunnel, or --tunnel together with --credentials-file.");
  }
  return {
    quick,
    hostname,
    publicUrl,
    localHost,
    localPort,
    localUrl,
    bootstrapSecret: input.bootstrapSecret,
    authMode,
    centralIssuer: input.centralIssuer,
    centralJwksUri: input.centralJwksUri,
    registerUrl,
    connectorToken,
    cloudflaredBin: input.cloudflaredBin ?? "cloudflared",
    tunnelProtocol: input.tunnelProtocol,
    logLevel: input.logLevel,
    noAutoupdate: input.noAutoupdate !== false,
    mode: token ? "token" : configPath ? "existing-config" : "generated-config",
    token,
    tunnel,
    credentialsFile,
    configPath
  };
}

export function deriveProjectTunnelName(cwd: string): string {
  const base = path.basename(cwd).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "vynodea";
  const suffix = createHash("sha1").update(path.resolve(cwd)).digest("hex").slice(0, 8);
  return `${base}-${suffix}`;
}

export function planProjectCloudflarePaths(input: { cwd: string; tunnelName?: string }): {
  baseDir: string;
  configPath: string;
  certPath: string;
  credentialsFile: string;
  metadataPath: string;
  tunnelName: string;
} {
  const baseDir = path.join(path.resolve(input.cwd), ".cloudflared");
  const tunnelName = input.tunnelName ?? deriveProjectTunnelName(input.cwd);
  return {
    baseDir,
    configPath: path.join(baseDir, "config.yml"),
    certPath: path.join(baseDir, "cert.pem"),
    credentialsFile: path.join(baseDir, `${tunnelName}.json`),
    metadataPath: path.join(baseDir, "vynodea.json"),
    tunnelName
  };
}

export function createCloudflareTunnelConfig(input: ResolvedCloudflareExposeOptions): string {
  if (input.mode !== "generated-config" || !input.credentialsFile || !input.tunnel) {
    throw new Error("Local Cloudflare Tunnel config requires a tunnel name/UUID and credentials file.");
  }
  const lines = [
    `tunnel: ${input.tunnel}`,
    `credentials-file: ${input.credentialsFile}`,
    "",
    "ingress:",
    `  - hostname: ${input.hostname}`,
    `    service: ${input.localUrl}`,
    "  - service: http_status:404",
    ""
  ];
  return lines.join("\n");
}

export function buildCloudflaredCommand(input: ResolvedCloudflareExposeOptions): { bin: string; args: string[] } {
  const args: string[] = [];
  if (input.mode === "generated-config" || input.mode === "existing-config") {
    if (!input.configPath || !input.tunnel) {
      throw new Error("Locally-managed Cloudflare Tunnel mode requires a config path and tunnel name/UUID.");
    }
    args.push("--config", input.configPath);
  }
  args.push("tunnel");
  if (input.tunnelProtocol) args.push("--protocol", input.tunnelProtocol);
  if (input.noAutoupdate) args.push("--no-autoupdate");
  if (input.logLevel) args.push("--loglevel", input.logLevel);
  args.push("run");
  if (input.mode === "token") {
    if (!input.token) throw new Error("Cloudflare Tunnel token is required.");
    args.push("--token", input.token);
  } else {
    args.push(input.tunnel!);
  }
  return { bin: input.cloudflaredBin, args };
}

export function buildCloudflaredQuickCommand(input: ResolvedCloudflareExposeOptions): { bin: string; args: string[] } {
  const args = ["tunnel"];
  if (input.tunnelProtocol) args.push("--protocol", input.tunnelProtocol);
  if (input.noAutoupdate) args.push("--no-autoupdate");
  if (input.logLevel) args.push("--loglevel", input.logLevel);
  args.push("--url", input.localUrl);
  return { bin: input.cloudflaredBin, args };
}

export function extractQuickTunnelUrl(text: string): string | undefined {
  const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/iu);
  return match?.[0];
}

export async function startCloudflareExposure(input: CloudflareExposeOptions): Promise<CloudflareExposeHandle> {
  const resolved = await resolveEffectiveCloudflareExposeOptions(resolveCloudflareExposeOptions(input));
  await assertCloudflaredInstalled(resolved.cloudflaredBin);
  if (resolved.tunnelProtocol === "http2" && !input.tunnelProtocol && (await isWarpRunning())) {
    process.stderr.write("Cloudflare WARP detected; using cloudflared --protocol http2 for a more reliable tunnel.\n");
  }
  if (resolved.mode === "quick") {
    if (resolved.authMode === "central") {
      const runtime = await startRuntimeForCloudflare(resolved);
      try {
        const tunnel = await startCloudflareQuickTunnel(resolved);
        try {
          await registerConnectorTarget(resolved, tunnel.publicUrl ?? resolved.publicUrl);
          const heartbeat = startConnectorHeartbeat(resolved, tunnel.publicUrl ?? resolved.publicUrl);
          return {
            publicUrl: resolved.publicUrl,
            localUrl: resolved.localUrl,
            runtime,
            tunnel,
            close: async () => {
              heartbeat.close();
              await tunnel.close();
              await runtime.close();
            }
          };
        } catch (error) {
          await tunnel.close();
          throw error;
        }
      } catch (error) {
        await runtime.close();
        throw error;
      }
    }
    const tunnel = await startCloudflareQuickTunnel(resolved);
    try {
      const runtime = await startRuntimeForCloudflare({ ...resolved, publicUrl: tunnel.publicUrl ?? resolved.publicUrl });
      return {
        publicUrl: tunnel.publicUrl ?? resolved.publicUrl,
        localUrl: resolved.localUrl,
        runtime,
        tunnel,
        close: async () => {
          await tunnel.close();
          await runtime.close();
        }
      };
    } catch (error) {
      await tunnel.close();
      throw error;
    }
  }
  const runtime = await startRuntimeForCloudflare(resolved);
  try {
    const tunnel = await startCloudflareTunnel(resolved);
    return {
      publicUrl: resolved.publicUrl,
      localUrl: resolved.localUrl,
      runtime,
      tunnel,
      close: async () => {
        await tunnel.close();
        await runtime.close();
      }
    };
  } catch (error) {
    await runtime.close();
    throw error;
  }
}

export async function registerConnectorTarget(input: ResolvedCloudflareExposeOptions, targetUrl: string): Promise<void> {
  if (!input.registerUrl || !input.connectorToken) return;
  const slug = runtimeSlugFromPublicUrl(input.publicUrl);
  const response = await fetch(`${input.registerUrl}/api/connectors/${encodeURIComponent(slug)}/target`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${input.connectorToken}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({ targetUrl })
  });
  if (!response.ok) {
    const body = await response.text();
    const detail = parseConnectorRegistrationError(body) ?? body;
    if (response.status === 401) {
      throw new ConnectorTokenRejectedError(
        [
          "Vynodea rejected the saved connector token.",
          detail ? `Details: ${detail}` : undefined,
          "Run `vynodea login --cloud` again, or open the dashboard and use configure this machine to refresh this profile."
        ]
          .filter(Boolean)
          .join("\n")
      );
    }
    throw new Error(`Failed to register connector target with Vynodea (${response.status}): ${detail}`);
  }
}

function startConnectorHeartbeat(input: ResolvedCloudflareExposeOptions, targetUrl: string): { close(): void } {
  if (!input.registerUrl || !input.connectorToken) return { close() {} };
  const timer = setInterval(() => {
    void registerConnectorTarget(input, targetUrl).catch((error) => {
      process.stderr.write(`Vynodea connector heartbeat failed: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  }, 30_000);
  timer.unref?.();
  return {
    close() {
      clearInterval(timer);
    }
  };
}

export async function startCloudflareQuickTunnel(input: ResolvedCloudflareExposeOptions): Promise<CloudflareTunnelHandle> {
  const config = loadConfig();
  await fs.mkdir(config.dataDir, { recursive: true });
  const quickHome = await fs.mkdtemp(path.join(config.dataDir, "cloudflare-quick-home-"));
  const command = buildCloudflaredQuickCommand(input);
  const child = execa(command.bin, command.args, {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    reject: false,
    env: {
      ...process.env,
      HOME: quickHome
    }
  });

  let discoveredUrl: string | undefined;
  let closing = false;
  const relay = (chunk: Buffer | string) => {
    const text = chunk.toString();
    if (!closing) writeVisibleQuickTunnelLog(text);
    discoveredUrl ??= extractQuickTunnelUrl(text);
  };
  child.stdout?.on("data", relay);
  child.stderr?.on("data", relay);

  const publicUrl = await waitForQuickTunnelUrl(child, () => discoveredUrl);
  const exited = child.then((result) => {
    if (result.exitCode && result.exitCode !== 0) {
      throw new Error(`cloudflared quick tunnel exited with code ${result.exitCode}`);
    }
  });

  return {
    mode: "quick",
    command,
    publicUrl,
    close: async () => {
      closing = true;
      await stopChild(child);
      await fs.rm(quickHome, { recursive: true, force: true });
    },
    exited
  };
}

function writeVisibleQuickTunnelLog(text: string): void {
  const visible = text
    .split(/(?<=\n)/u)
    .filter((line) => !isIgnorableQuickTunnelLogLine(line))
    .join("");
  if (visible) process.stderr.write(visible);
}

function isIgnorableQuickTunnelLogLine(line: string): boolean {
  return line.includes("Cannot determine default configuration path") || line.includes("Cannot determine default origin certificate path");
}

export async function bootstrapProjectCloudflare(input: ProjectCloudflareBootstrapOptions): Promise<CloudflareExposeOptions> {
  if (!input.hostname) {
    throw new Error("Project-local Cloudflare bootstrap requires --hostname.");
  }
  const cwd = path.resolve(input.cwd ?? process.cwd());
  const cloudflaredBin = input.cloudflaredBin ?? "cloudflared";
  await assertCloudflaredInstalled(cloudflaredBin);

  const planned = planProjectCloudflarePaths({ cwd, tunnelName: input.tunnelName });
  await fs.mkdir(planned.baseDir, { recursive: true });

  const existingMetadata = await readProjectCloudflareMetadata(planned.metadataPath);
  const tunnelName = existingMetadata?.tunnelName ?? planned.tunnelName;
  const project = planProjectCloudflarePaths({ cwd, tunnelName });

  if (!(await fileExists(project.certPath))) {
    await runCloudflaredCommand({
      bin: cloudflaredBin,
      args: ["tunnel", "--origincert", project.certPath, "login"],
      stdio: "inherit"
    });
  }

  if (!(await fileExists(project.credentialsFile))) {
    await runCloudflaredCommand({
      bin: cloudflaredBin,
      args: ["tunnel", "--origincert", project.certPath, "create", tunnelName, "--cred-file", project.credentialsFile],
      stdio: "inherit"
    });
  }

  const tunnelId = await readTunnelId(project.credentialsFile);
  const publicUrl = normalizePublicUrl(input.publicUrl ?? `https://${input.hostname}`);
  const metadata: ProjectCloudflareMetadata = {
    version: 1,
    hostname: input.hostname,
    publicUrl,
    tunnelName,
    tunnelId,
    configPath: project.configPath,
    credentialsFile: project.credentialsFile,
    certPath: project.certPath
  };

  const shouldProvisionDns =
    !existingMetadata ||
    existingMetadata.hostname !== input.hostname ||
    existingMetadata.tunnelName !== tunnelName ||
    input.overwriteDns === true;
  if (shouldProvisionDns) {
    const routeArgs = ["tunnel", "--origincert", project.certPath, "route", "dns", tunnelName, input.hostname];
    if (input.overwriteDns) routeArgs.push("--overwrite-dns");
    await runCloudflaredCommand({
      bin: cloudflaredBin,
      args: routeArgs,
      stdio: "inherit"
    });
  }

  const resolvedForConfig = resolveCloudflareExposeOptions({
    hostname: input.hostname,
    publicUrl,
    localHost: input.localHost,
    localPort: input.localPort,
    bootstrapSecret: input.bootstrapSecret,
    cloudflaredBin,
    tunnelProtocol: input.tunnelProtocol,
    logLevel: input.logLevel,
    noAutoupdate: input.noAutoupdate,
    tunnel: tunnelName,
    credentialsFile: project.credentialsFile,
    cwd
  });
  await fs.writeFile(
    project.configPath,
    createCloudflareTunnelConfig({ ...resolvedForConfig, mode: "generated-config", tunnel: tunnelId ?? tunnelName }),
    "utf8"
  );
  await fs.writeFile(project.metadataPath, JSON.stringify(metadata, null, 2), "utf8");

  return {
    hostname: input.hostname,
    publicUrl,
    localHost: input.localHost,
    localPort: input.localPort,
    bootstrapSecret: input.bootstrapSecret,
    cloudflaredBin,
    tunnelProtocol: input.tunnelProtocol,
    logLevel: input.logLevel,
    noAutoupdate: input.noAutoupdate,
    tunnel: tunnelName,
    configPath: project.configPath,
    cwd
  };
}

async function resolveEffectiveCloudflareExposeOptions(input: ResolvedCloudflareExposeOptions): Promise<ResolvedCloudflareExposeOptions> {
  if (input.tunnelProtocol || process.env.VYNODEA_CLOUDFLARED_PROTOCOL) {
    return {
      ...input,
      tunnelProtocol: normalizeCloudflaredProtocol(input.tunnelProtocol ?? process.env.VYNODEA_CLOUDFLARED_PROTOCOL)
    };
  }
  if (await isWarpRunning()) return { ...input, tunnelProtocol: "http2" };
  return input;
}

function normalizeCloudflaredProtocol(value: string | undefined): CloudflaredProtocol | undefined {
  if (!value) return undefined;
  if (value === "auto" || value === "http2" || value === "quic") return value;
  throw new Error("cloudflared protocol must be one of: auto, http2, quic.");
}

async function isWarpRunning(): Promise<boolean> {
  if (process.env.VYNODEA_ASSUME_WARP === "true") return true;
  if (process.env.VYNODEA_ASSUME_WARP === "false") return false;
  try {
    const result = await execa("pgrep", ["-fl", "Cloudflare WARP|CloudflareWARP|warp-svc|warp-taskbar"], { reject: false, timeout: 2_000 });
    return result.exitCode === 0 && /Cloudflare WARP|CloudflareWARP|warp-svc|warp-taskbar/iu.test(result.stdout);
  } catch {
    return false;
  }
}

export async function startCloudflareTunnel(input: ResolvedCloudflareExposeOptions): Promise<CloudflareTunnelHandle> {
  let configPath = input.configPath;
  if (input.mode === "generated-config") {
    const config = loadConfig();
    configPath ??= path.join(config.dataDir, "cloudflare", `${input.hostname}.yml`);
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(configPath, createCloudflareTunnelConfig({ ...input, configPath }), "utf8");
  } else if (input.mode === "existing-config") {
    await fs.access(configPath!);
  }

  const command = buildCloudflaredCommand({ ...input, configPath });
  const child = execa(command.bin, command.args, {
    stdout: "inherit",
    stderr: "inherit",
    stdin: "inherit",
    reject: false
  });
  const exited = child.then((result) => {
    if (result.exitCode && result.exitCode !== 0) {
      throw new Error(`cloudflared exited with code ${result.exitCode}`);
    }
  });
  return {
    mode: input.mode,
    command,
    configPath,
    close: async () => {
      await stopChild(child);
    },
    exited
  };
}

async function startRuntimeForCloudflare(input: ResolvedCloudflareExposeOptions): Promise<{ url: string; close(): Promise<void> }> {
  process.env.VYNODEA_HTTP_HOST = input.localHost;
  process.env.VYNODEA_HTTP_PORT = String(input.localPort);
  process.env.VYNODEA_OAUTH_ENABLED = "true";
  process.env.VYNODEA_OAUTH_MODE = input.authMode;
  process.env.VYNODEA_PUBLIC_URL = input.publicUrl;
  process.env.VYNODEA_MCP_RESOURCE = `${input.publicUrl}/mcp`;
  if (input.authMode === "central") {
    const issuer = (input.centralIssuer ?? process.env.VYNODEA_CENTRAL_OAUTH_ISSUER ?? "https://vynodea.dev").replace(/\/$/, "");
    process.env.VYNODEA_OAUTH_ISSUER = issuer;
    process.env.VYNODEA_OAUTH_JWKS_URI = input.centralJwksUri ?? `${issuer}/oauth/jwks`;
    delete process.env.VYNODEA_OAUTH_BOOTSTRAP_SECRET;
  } else if (input.bootstrapSecret) {
    process.env.VYNODEA_OAUTH_ISSUER = input.publicUrl;
    process.env.VYNODEA_OAUTH_JWKS_URI = `${input.publicUrl}/oauth/jwks`;
    process.env.VYNODEA_OAUTH_BOOTSTRAP_SECRET = input.bootstrapSecret;
  }
  return runHttpMcpServer();
}

async function assertCloudflaredInstalled(bin: string): Promise<void> {
  const result = await execa(bin, ["--version"], { reject: false, timeout: 10_000 });
  if (result.exitCode !== 0) {
    throw new Error(`cloudflared is not available. Install it first or pass --cloudflared-bin. ${result.stderr || result.shortMessage || ""}`.trim());
  }
}

async function waitForQuickTunnelUrl(
  child: { exitCode: number | null; catch: (onRejected?: (reason: unknown) => unknown) => Promise<unknown> },
  getUrl: () => string | undefined
): Promise<string> {
  const timeoutAt = Date.now() + 30_000;
  while (Date.now() < timeoutAt) {
    const url = getUrl();
    if (url) return url;
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await child.catch(() => undefined);
  const url = getUrl();
  if (url) return url;
  throw new Error("cloudflared quick tunnel did not report a trycloudflare.com URL within 30 seconds.");
}

async function runCloudflaredCommand(input: { bin: string; args: string[]; stdio: "inherit" | "pipe" }): Promise<void> {
  const result = await execa(input.bin, input.args, {
    stdio: input.stdio,
    reject: false
  });
  if (result.exitCode !== 0) {
    throw new Error(`cloudflared ${input.args.join(" ")} failed: ${(result.stderr || result.shortMessage || "command failed").trim()}`);
  }
}

async function readTunnelId(credentialsFile: string): Promise<string | undefined> {
  const raw = await fs.readFile(credentialsFile, "utf8");
  return stringField(parseJson(raw), "TunnelID");
}

async function readProjectCloudflareMetadata(metadataPath: string): Promise<ProjectCloudflareMetadata | undefined> {
  try {
    const raw = await fs.readFile(metadataPath, "utf8");
    return parseProjectCloudflareMetadata(parseJson(raw));
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return false;
    throw error;
  }
}

async function stopChild(child: { exitCode: number | null; kill: (signal?: NodeJS.Signals | number) => boolean; catch: (onRejected?: (reason: unknown) => unknown) => Promise<unknown> }): Promise<void> {
  if (child.exitCode !== null) {
    await child.catch(() => undefined);
    return;
  }
  child.kill("SIGTERM");
  const forceKill = setTimeout(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  }, 5_000);
  try {
    await child.catch(() => undefined);
  } finally {
    clearTimeout(forceKill);
  }
}

function parseConnectorRegistrationError(body: string): string | undefined {
  try {
    return stringField(parseJson(body), "error");
  } catch {
    return body.trim() || undefined;
  }
}

function parseJson(raw: string): unknown {
  return JSON.parse(raw);
}

function parseProjectCloudflareMetadata(input: unknown): ProjectCloudflareMetadata | undefined {
  const version = numberField(input, "version");
  const hostname = stringField(input, "hostname");
  const publicUrl = stringField(input, "publicUrl");
  const tunnelName = stringField(input, "tunnelName");
  const configPath = stringField(input, "configPath");
  const credentialsFile = stringField(input, "credentialsFile");
  const certPath = stringField(input, "certPath");
  if (version !== 1 || !hostname || !publicUrl || !tunnelName || !configPath || !credentialsFile || !certPath) return undefined;
  return {
    version,
    hostname,
    publicUrl,
    tunnelName,
    tunnelId: stringField(input, "tunnelId"),
    configPath,
    credentialsFile,
    certPath
  };
}

function stringField(input: unknown, key: string): string | undefined {
  const value = objectField(input, key);
  return typeof value === "string" ? value : undefined;
}

function numberField(input: unknown, key: string): number | undefined {
  const value = objectField(input, key);
  return typeof value === "number" ? value : undefined;
}

function objectField(input: unknown, key: string): unknown {
  return typeof input === "object" && input !== null && key in input ? Reflect.get(input, key) : undefined;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}

function normalizePublicUrl(value?: string): string {
  if (!value) {
    throw new Error(
      [
        "Tell Vynodea which public URL to use.",
        "",
        "Hosted Vynodea Cloud setup:",
        "  vynodea login --cloud",
        "  vynodea start --cloud",
        "",
        "Manual Cloudflare setup:",
        "  vynodea expose cloudflare --hostname runtime.example.com --public-url https://runtime.example.com"
      ].join("\n")
    );
  }
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error("Cloudflare public URL must use https.");
  if (url.pathname !== "/" && url.pathname !== "") throw new Error("Cloudflare public URL must be an origin such as https://runtime.example.com, not a path.");
  url.pathname = "";
  return url.href.replace(/\/$/, "");
}

function normalizeQuickPublicUrl(value?: string): string {
  if (!value) return "https://pending.trycloudflare.invalid";
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error("Cloudflare quick public URL must use https.");
  url.pathname = "";
  return url.href.replace(/\/$/, "");
}

function normalizeOrigin(value: string): string {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Registration URL must be http or https.");
  url.pathname = "";
  url.search = "";
  url.hash = "";
  return url.href.replace(/\/$/, "");
}

function runtimeSlugFromPublicUrl(publicUrl: string): string {
  const hostname = new URL(publicUrl).hostname;
  const [label, ...rest] = hostname.split(".");
  const slug = label?.endsWith("-rt") ? label.slice(0, -"rt".length - 1) : label?.startsWith("rt-") ? label.slice("rt-".length) : label;
  if (!slug || rest.length < 2 || !/^[a-z0-9-]+$/iu.test(slug)) {
    throw new Error("Public URL must use the hosted runtime shape https://<slug>-rt.<domain> for connector registration.");
  }
  return slug.toLowerCase();
}
