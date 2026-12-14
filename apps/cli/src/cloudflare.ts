// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import { loadConfig, runHttpMcpServer } from "@vynodea/server";
import { callRoute, CONNECTOR_HEARTBEAT_INTERVAL_MS, connectorRoutes, ContractHttpError, oauthPaths, runtimeSlugFromPublicUrl } from "@vynodea/shared";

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
  centralRuntimeId?: string;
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
  centralRuntimeId?: string;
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
  connected?: Promise<void>;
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
  pruneStale?: boolean;
  pruneStaleDays?: number;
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

export interface CloudflareTunnelPruneResult {
  inspected: number;
  deleted: Array<{ id?: string; name: string; lastUsedAt?: string }>;
  skipped: Array<{ id?: string; name: string; reason: string }>;
}

interface CloudflaredTunnelListItem {
  id?: string;
  name: string;
  createdAt?: string;
  deletedAt?: string;
  connsActiveAt?: string;
  connsInactiveAt?: string;
  status?: string;
  connections: unknown[];
}

const VYNODEA_TUNNEL_NAME_PREFIX = "vynodea-";
const DEFAULT_PRUNE_STALE_DAYS = 30;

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
      centralRuntimeId: input.centralRuntimeId,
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
  const label = path.basename(cwd).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "runtime";
  const base = label.startsWith(VYNODEA_TUNNEL_NAME_PREFIX) ? label : `${VYNODEA_TUNNEL_NAME_PREFIX}${label}`;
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
        const tunnel = await startConnectedQuickTunnel(resolved);
        const supervised = superviseQuickTunnel(resolved, tunnel);
        return {
          publicUrl: resolved.publicUrl,
          localUrl: resolved.localUrl,
          runtime,
          tunnel: supervised,
          close: async () => {
            await supervised.close();
            await runtime.close();
          }
        };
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
  const slug = hostedRuntimeSlug(input.publicUrl);
  try {
    await callRoute(input.registerUrl, connectorRoutes.target, {
      params: { slug },
      body: { targetUrl },
      bearer: input.connectorToken,
      signal: AbortSignal.timeout(20_000)
    });
  } catch (error) {
    if (!(error instanceof ContractHttpError)) throw error;
    if (error.status === 401 || error.status === 404) {
      throw new ConnectorTokenRejectedError(
        [
          "Vynodea rejected the saved connector token.",
          `Details: ${error.message}`,
          "Run `vynodea remote login` again, or open the dashboard and use configure this machine to refresh this profile."
        ].join("\n")
      );
    }
    if (error.status === 429) {
      throw new ConnectorRateLimitedError(`Vynodea is limiting connector updates from this machine (${error.message}).`);
    }
    throw new Error(`Failed to register connector target with Vynodea (${error.status}): ${error.message}`);
  }
}

// Unref'd: the runtime and cloudflared keep the process alive, so a retry wait
// shouldn't keep it running after Ctrl-C.
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms).unref());

// Cloudflare rate limits quick tunnel creation, so a failed start is retried a few times.
async function startQuickTunnelWithRetry(input: ResolvedCloudflareExposeOptions): Promise<CloudflareTunnelHandle> {
  const delays = [5_000, 15_000, 30_000];
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await startCloudflareQuickTunnel(input);
    } catch (error) {
      const delay = delays[attempt];
      if (delay === undefined) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Could not start the Cloudflare tunnel (${reason}). Retrying in ${delay / 1000}s...\n`);
      await sleep(delay);
    }
  }
}

// A new quick tunnel hostname can take a few seconds to answer, and the control plane checks it before accepting it.
class ConnectorRateLimitedError extends Error {}

async function startConnectedQuickTunnel(
  input: ResolvedCloudflareExposeOptions,
  options: { started?: (tunnel: CloudflareTunnelHandle) => void; stopped?: () => boolean } = {}
): Promise<CloudflareTunnelHandle> {
  const tunnel = await startQuickTunnelWithRetry(input);
  options.started?.(tunnel);
  try {
    await tunnel.connected;
    await registerWhenReachable(input, tunnel.publicUrl ?? input.publicUrl, options.stopped);
    return tunnel;
  } catch (error) {
    await tunnel.close();
    throw error;
  }
}

// The public URL stays the same when the quick tunnel changes, so if cloudflared dies
// (killed, crashed, laptop asleep too long) start a new one and point Vynodea Remote at it.
// exited settles only on close, or when Vynodea rejects the connector token.
function superviseQuickTunnel(input: ResolvedCloudflareExposeOptions, first: CloudflareTunnelHandle): CloudflareTunnelHandle {
  let current = first;
  let starting: CloudflareTunnelHandle | undefined;
  let heartbeat = startConnectorHeartbeat(input, first.publicUrl ?? input.publicUrl);
  let closing = false;
  let settle!: (error?: unknown) => void;
  const exited = new Promise<void>((resolve, reject) => {
    settle = (error) => (error === undefined ? resolve() : reject(error));
  });
  exited.catch(() => undefined);

  const restart = async () => {
    heartbeat.close();
    for (let attempt = 1; !closing; attempt += 1) {
      process.stderr.write("cloudflared stopped. Starting a new tunnel...\n");
      try {
        const next = await startConnectedQuickTunnel(input, { started: (tunnel) => (starting = tunnel), stopped: () => closing });
        starting = undefined;
        if (closing) {
          await next.close();
          return;
        }
        current = next;
        heartbeat = startConnectorHeartbeat(input, next.publicUrl ?? input.publicUrl);
        process.stderr.write("Tunnel is back.\n");
        watch(next);
        return;
      } catch (error) {
        starting = undefined;
        if (closing) return;
        if (error instanceof ConnectorTokenRejectedError) {
          settle(error);
          return;
        }
        const wait = Math.min(60_000, attempt * 5_000);
        process.stderr.write(`Could not start a new tunnel: ${error instanceof Error ? error.message : String(error)} Retrying in ${wait / 1000}s.\n`);
        await sleep(wait);
      }
    }
  };
  const watch = (tunnel: CloudflareTunnelHandle) => {
    void tunnel.exited
      .catch(() => undefined)
      .then(() => (closing || tunnel !== current ? undefined : restart()));
  };
  watch(first);

  return {
    mode: first.mode,
    command: first.command,
    get publicUrl() {
      return current.publicUrl;
    },
    connected: first.connected,
    close: async () => {
      closing = true;
      heartbeat.close();
      await Promise.all([current.close(), starting?.close()]);
      settle();
    },
    exited
  };
}

async function registerWhenReachable(input: ResolvedCloudflareExposeOptions, targetUrl: string, stopped = () => false): Promise<void> {
  const deadline = Date.now() + 180_000;
  let waitingForTunnel = false;
  for (;;) {
    if (stopped()) throw new Error("Stopped.");
    try {
      await registerConnectorTarget(input, targetUrl);
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (Date.now() > deadline) throw error;
      if (error instanceof ConnectorRateLimitedError) {
        process.stderr.write(`${message} Retrying in 30s...\n`);
        await sleep(30_000);
        continue;
      }
      if (!message.includes("health check failed")) throw error;
      if (!waitingForTunnel) process.stderr.write("Waiting for the Cloudflare tunnel to come online...\n");
      waitingForTunnel = true;
      await sleep(5_000);
    }
  }
}

function startConnectorHeartbeat(input: ResolvedCloudflareExposeOptions, targetUrl: string): { close(): void } {
  if (!input.registerUrl || !input.connectorToken) return { close() {} };
  const timer = setInterval(() => {
    void registerConnectorTarget(input, targetUrl).catch((error) => {
      process.stderr.write(`Vynodea connector heartbeat failed: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  }, CONNECTOR_HEARTBEAT_INTERVAL_MS);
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
  let rateLimited = false;
  let closing = false;
  let markConnected = () => {};
  const connected = new Promise<void>((resolve) => {
    markConnected = resolve;
  });
  const relay = (chunk: Buffer | string) => {
    const text = chunk.toString();
    if (!closing) writeVisibleQuickTunnelLog(text);
    discoveredUrl ??= extractQuickTunnelUrl(text);
    if (text.includes("status 429")) rateLimited = true;
    if (text.includes("Registered tunnel connection")) markConnected();
  };
  child.stdout?.on("data", relay);
  child.stderr?.on("data", relay);

  let publicUrl: string;
  try {
    publicUrl = await waitForQuickTunnelUrl(child, () => discoveredUrl);
  } catch (error) {
    await stopChild(child);
    await fs.rm(quickHome, { recursive: true, force: true });
    if (rateLimited) throw new Error("Cloudflare is limiting new quick tunnels from this network (HTTP 429)");
    throw error;
  }
  const exited = child.then((result) => {
    if (result.exitCode && result.exitCode !== 0) {
      throw new Error(`cloudflared quick tunnel exited with code ${result.exitCode}`);
    }
  });
  // Callers await this once the tunnel is up. If cloudflared dies before then, the rejection
  // must not end the process before they get to clean up.
  exited.catch(() => undefined);

  return {
    mode: "quick",
    command,
    publicUrl,
    connected: Promise.race([connected, sleep(20_000)]).then(() => undefined),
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

// cloudflared is chatty at INF level; keep its warnings and errors, and everything when debugging.
function isIgnorableQuickTunnelLogLine(line: string): boolean {
  if (process.env.VYNODEA_LOG_LEVEL === "debug") return false;
  if (/^\S+ INF /u.test(line)) return true;
  if (/quick tunnel provisioning failed with status 429/u.test(line)) return true;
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
    if (input.pruneStale) {
      const pruneResult = await pruneStaleVynodeaCloudflareTunnels({
        cloudflaredBin,
        certPath: project.certPath,
        staleDays: input.pruneStaleDays ?? DEFAULT_PRUNE_STALE_DAYS
      });
      writePruneSummary(pruneResult, input.pruneStaleDays ?? DEFAULT_PRUNE_STALE_DAYS);
    }
    try {
      await runCloudflaredCommand({
        bin: cloudflaredBin,
        args: ["tunnel", "--origincert", project.certPath, "create", tunnelName, "--cred-file", project.credentialsFile],
        stdio: "inherit"
      });
    } catch (error) {
      throw new Error(projectTunnelCreateErrorMessage(error, input.pruneStaleDays ?? DEFAULT_PRUNE_STALE_DAYS));
    }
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

export async function pruneStaleVynodeaCloudflareTunnels(input: {
  cloudflaredBin?: string;
  certPath: string;
  staleDays?: number;
  now?: Date;
}): Promise<CloudflareTunnelPruneResult> {
  const staleDays = input.staleDays ?? DEFAULT_PRUNE_STALE_DAYS;
  if (!Number.isInteger(staleDays) || staleDays < 1) {
    throw new Error("--prune-stale-days must be a positive integer.");
  }
  const cloudflaredBin = input.cloudflaredBin ?? "cloudflared";
  const tunnels = await listCloudflaredTunnels({
    cloudflaredBin,
    certPath: input.certPath,
    namePrefix: VYNODEA_TUNNEL_NAME_PREFIX
  });
  const cutoff = (input.now ?? new Date()).getTime() - staleDays * 24 * 60 * 60 * 1000;
  const result: CloudflareTunnelPruneResult = { inspected: tunnels.length, deleted: [], skipped: [] };
  for (const tunnel of tunnels) {
    const lastUsed = tunnelLastUsedAt(tunnel);
    if (isDeletedTunnel(tunnel)) {
      result.skipped.push({ id: tunnel.id, name: tunnel.name, reason: "already deleted" });
      continue;
    }
    if (isActiveTunnel(tunnel)) {
      result.skipped.push({ id: tunnel.id, name: tunnel.name, reason: "active connections" });
      continue;
    }
    if (!lastUsed) {
      result.skipped.push({ id: tunnel.id, name: tunnel.name, reason: "missing age metadata" });
      continue;
    }
    if (lastUsed.getTime() > cutoff) {
      result.skipped.push({ id: tunnel.id, name: tunnel.name, reason: `inactive for less than ${staleDays} days` });
      continue;
    }
    const target = tunnel.id ?? tunnel.name;
    await runCloudflaredCommand({
      bin: cloudflaredBin,
      args: ["tunnel", "--origincert", input.certPath, "delete", target],
      stdio: "pipe"
    });
    result.deleted.push({ id: tunnel.id, name: tunnel.name, lastUsedAt: lastUsed.toISOString() });
  }
  return result;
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
  // Callers await this once the tunnel is up. If cloudflared dies before then, the rejection
  // must not end the process before they get to clean up.
  exited.catch(() => undefined);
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
    process.env.VYNODEA_OAUTH_JWKS_URI = input.centralJwksUri ?? `${issuer}${oauthPaths.jwks}`;
    if (input.centralRuntimeId) process.env.VYNODEA_CENTRAL_RUNTIME_ID = input.centralRuntimeId;
    else delete process.env.VYNODEA_CENTRAL_RUNTIME_ID;
    if (input.connectorToken) process.env.VYNODEA_CONNECTOR_TOKEN = input.connectorToken;
    else delete process.env.VYNODEA_CONNECTOR_TOKEN;
    delete process.env.VYNODEA_OAUTH_BOOTSTRAP_SECRET;
  } else if (input.bootstrapSecret) {
    process.env.VYNODEA_OAUTH_ISSUER = input.publicUrl;
    process.env.VYNODEA_OAUTH_JWKS_URI = `${input.publicUrl}${oauthPaths.jwks}`;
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
  throw new Error("cloudflared did not report a trycloudflare.com URL within 30 seconds");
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

async function listCloudflaredTunnels(input: { cloudflaredBin: string; certPath: string; namePrefix: string }): Promise<CloudflaredTunnelListItem[]> {
  const result = await execa(input.cloudflaredBin, ["tunnel", "--origincert", input.certPath, "list", "--output", "json", "--name-prefix", input.namePrefix], {
    reject: false
  });
  if (result.exitCode !== 0) {
    throw new Error(`cloudflared tunnel list failed: ${(result.stderr || result.shortMessage || "command failed").trim()}`);
  }
  return parseCloudflaredTunnelList(result.stdout);
}

function parseCloudflaredTunnelList(raw: string): CloudflaredTunnelListItem[] {
  const parsed = parseJson(raw || "[]");
  if (!Array.isArray(parsed)) throw new Error("cloudflared tunnel list did not return a JSON array.");
  const tunnels: CloudflaredTunnelListItem[] = [];
  for (const item of parsed) {
    const name = stringField(item, "name") ?? stringField(item, "Name");
    if (!name) continue;
    const rawConnections = objectField(item, "connections");
    const tunnel: CloudflaredTunnelListItem = {
      name,
      connections: Array.isArray(rawConnections) ? rawConnections : []
    };
    const id = stringField(item, "id") ?? stringField(item, "ID") ?? stringField(item, "uuid");
    const createdAt = stringField(item, "created_at") ?? stringField(item, "createdAt");
    const deletedAt = stringField(item, "deleted_at") ?? stringField(item, "deletedAt");
    const connsActiveAt = stringField(item, "conns_active_at") ?? stringField(item, "connsActiveAt");
    const connsInactiveAt = stringField(item, "conns_inactive_at") ?? stringField(item, "connsInactiveAt");
    const status = stringField(item, "status") ?? stringField(item, "Status");
    if (id) tunnel.id = id;
    if (createdAt) tunnel.createdAt = createdAt;
    if (deletedAt) tunnel.deletedAt = deletedAt;
    if (connsActiveAt) tunnel.connsActiveAt = connsActiveAt;
    if (connsInactiveAt) tunnel.connsInactiveAt = connsInactiveAt;
    if (status) tunnel.status = status;
    tunnels.push(tunnel);
  }
  return tunnels;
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

function writePruneSummary(result: CloudflareTunnelPruneResult, staleDays: number): void {
  if (result.deleted.length === 0) {
    process.stderr.write(`No inactive Vynodea Cloudflare tunnels older than ${staleDays} days were pruned.\n`);
    return;
  }
  const names = result.deleted.map((tunnel) => tunnel.name).join(", ");
  process.stderr.write(`Pruned ${result.deleted.length} inactive Vynodea Cloudflare tunnel(s): ${names}\n`);
}

function projectTunnelCreateErrorMessage(error: unknown, staleDays: number): string {
  const original = error instanceof Error ? error.message : String(error);
  const quotaHint = /quota|limit|maximum|exceeded|1000|too many/iu.test(original)
    ? "Cloudflare appears to be refusing the new named tunnel because the account quota may be full."
    : "Cloudflare refused to create the named tunnel.";
  return [
    quotaHint,
    "The browser login/origin certificate step is still usable without tunnel quota; only named tunnel creation consumes a slot.",
    `Retry with --prune-stale to remove inactive Vynodea-created tunnels older than ${staleDays} days, or use --prune-stale-days <days> to choose a different cutoff.`,
    "Manual recovery: run `cloudflared tunnel list`, then `cloudflared tunnel delete <NAME or UUID>` for tunnels you no longer use.",
    `Original error: ${original}`
  ].join("\n");
}

function isDeletedTunnel(tunnel: CloudflaredTunnelListItem): boolean {
  return Boolean(tunnel.deletedAt) || tunnel.status?.toLowerCase() === "deleted";
}

function isActiveTunnel(tunnel: CloudflaredTunnelListItem): boolean {
  const status = tunnel.status?.toLowerCase();
  return tunnel.connections.length > 0 || status === "healthy" || status === "degraded";
}

function tunnelLastUsedAt(tunnel: CloudflaredTunnelListItem): Date | undefined {
  return parseOptionalDate(tunnel.connsInactiveAt) ?? parseOptionalDate(tunnel.connsActiveAt) ?? parseOptionalDate(tunnel.createdAt);
}

function parseOptionalDate(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function normalizePublicUrl(value?: string): string {
  if (!value) {
    throw new Error(
      [
        "Tell Vynodea which public URL to use.",
        "",
        "Hosted Vynodea Remote setup:",
        "  vynodea remote login",
        "  vynodea remote connect",
        "",
        "Manual Cloudflare setup:",
        "  vynodea tunnel cloudflare --hostname runtime.example.com --public-url https://runtime.example.com"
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

function hostedRuntimeSlug(publicUrl: string): string {
  const slug = runtimeSlugFromPublicUrl(publicUrl);
  if (!slug) throw new Error("Public URL must use the hosted runtime shape https://<slug>-rt.<domain> for connector registration.");
  return slug;
}
