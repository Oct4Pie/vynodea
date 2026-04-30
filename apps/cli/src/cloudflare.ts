import fs from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import { loadConfig, runHttpMcpServer } from "@mcp-dev-runtime/server";

export interface CloudflareExposeOptions {
  hostname?: string;
  publicUrl?: string;
  localHost?: string;
  localPort?: number;
  bootstrapSecret?: string;
  cloudflaredBin?: string;
  logLevel?: string;
  noAutoupdate?: boolean;
  token?: string;
  tunnel?: string;
  credentialsFile?: string;
  configPath?: string;
}

export interface ResolvedCloudflareExposeOptions {
  hostname: string;
  publicUrl: string;
  localHost: string;
  localPort: number;
  localUrl: string;
  bootstrapSecret?: string;
  cloudflaredBin: string;
  logLevel?: string;
  noAutoupdate: boolean;
  mode: "token" | "generated-config" | "existing-config";
  token?: string;
  tunnel?: string;
  credentialsFile?: string;
  configPath?: string;
}

export interface CloudflareTunnelHandle {
  mode: ResolvedCloudflareExposeOptions["mode"];
  command: { bin: string; args: string[] };
  configPath?: string;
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

export function resolveCloudflareExposeOptions(input: CloudflareExposeOptions): ResolvedCloudflareExposeOptions {
  const localHost = input.localHost ?? "127.0.0.1";
  const localPort = input.localPort ?? 3939;
  const localUrl = `http://${localHost}:${localPort}`;
  const publicUrl = normalizePublicUrl(input.publicUrl ?? (input.hostname ? `https://${input.hostname}` : undefined));
  const hostname = input.hostname ?? new URL(publicUrl).hostname;
  const token = input.token?.trim();
  const tunnel = input.tunnel?.trim();
  const credentialsFile = input.credentialsFile?.trim();
  const configPath = input.configPath?.trim();
  if (token && (tunnel || credentialsFile || configPath)) {
    throw new Error("Choose either dashboard-managed Cloudflare Tunnel (--token) or a locally-managed tunnel configuration.");
  }
  if (configPath) {
    if (!tunnel) {
      throw new Error("Using an existing cloudflared config requires --tunnel so devruntime knows which tunnel replica to run.");
    }
    if (credentialsFile) {
      throw new Error("When --config-path is provided, credentials must come from that config file. Do not also pass --credentials-file.");
    }
  } else if (!token && !(tunnel && credentialsFile)) {
    throw new Error("Provide either --token, --config-path with --tunnel, or --tunnel together with --credentials-file.");
  }
  return {
    hostname,
    publicUrl,
    localHost,
    localPort,
    localUrl,
    bootstrapSecret: input.bootstrapSecret,
    cloudflaredBin: input.cloudflaredBin ?? "cloudflared",
    logLevel: input.logLevel,
    noAutoupdate: input.noAutoupdate !== false,
    mode: token ? "token" : configPath ? "existing-config" : "generated-config",
    token,
    tunnel,
    credentialsFile,
    configPath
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

export async function startCloudflareExposure(input: CloudflareExposeOptions): Promise<CloudflareExposeHandle> {
  const resolved = resolveCloudflareExposeOptions(input);
  await assertCloudflaredInstalled(resolved.cloudflaredBin);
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
  process.env.DEVRUNTIME_HTTP_HOST = input.localHost;
  process.env.DEVRUNTIME_HTTP_PORT = String(input.localPort);
  process.env.DEVRUNTIME_OAUTH_ENABLED = "true";
  process.env.DEVRUNTIME_PUBLIC_URL = input.publicUrl;
  if (input.bootstrapSecret) process.env.DEVRUNTIME_OAUTH_BOOTSTRAP_SECRET = input.bootstrapSecret;
  return runHttpMcpServer();
}

async function assertCloudflaredInstalled(bin: string): Promise<void> {
  const result = await execa(bin, ["--version"], { reject: false, timeout: 10_000 });
  if (result.exitCode !== 0) {
    throw new Error(`cloudflared is not available. Install it first or pass --cloudflared-bin. ${result.stderr || result.shortMessage || ""}`.trim());
  }
}

async function stopChild(child: { exitCode: number | null; kill: (...args: any[]) => boolean; catch: (onRejected?: (reason: unknown) => unknown) => Promise<unknown> }): Promise<void> {
  if (child.exitCode !== null) {
    await child.catch(() => undefined);
    return;
  }
  child.kill("SIGTERM", { forceKillAfterTimeout: 5_000 });
  await child.catch(() => undefined);
}

function normalizePublicUrl(value?: string): string {
  if (!value) throw new Error("Provide --hostname or --public-url for the public Cloudflare MCP origin.");
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error("Cloudflare public URL must use https.");
  if (url.pathname !== "/" && url.pathname !== "") throw new Error("Cloudflare public URL must be an origin such as https://runtime.example.com, not a path.");
  url.pathname = "";
  return url.href.replace(/\/$/, "");
}
