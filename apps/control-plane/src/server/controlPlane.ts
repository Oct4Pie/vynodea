import crypto from "node:crypto";
import path from "node:path";
import type { ControlPlaneConfig, RuntimeRegistration, TunnelProvider } from "./types.js";
import { ControlPlaneStateStore } from "./stateStore.js";

export class ControlPlaneService {
  private readonly store: ControlPlaneStateStore;

  constructor(
    private readonly config: ControlPlaneConfig,
    private readonly tunnels: TunnelProvider
  ) {
    this.store = new ControlPlaneStateStore(config.statePath);
  }

  async summary(): Promise<{ cloudflareMode: "live" | "mock"; rootDomain: string; publicBaseUrl: string; runtimeLocalService: string; runtimes: RuntimeRegistration[] }> {
    const state = await this.store.read();
    return {
      cloudflareMode: this.config.cloudflare.mode,
      rootDomain: this.config.rootDomain,
      publicBaseUrl: this.config.publicBaseUrl,
      runtimeLocalService: this.config.runtimeLocalService,
      runtimes: state.runtimes
    };
  }

  async listRuntimes(): Promise<RuntimeRegistration[]> {
    return (await this.store.read()).runtimes;
  }

  async getRuntime(runtimeId: string): Promise<RuntimeRegistration> {
    const runtime = (await this.store.read()).runtimes.find((item) => item.id === runtimeId || item.slug === runtimeId);
    if (!runtime) throw notFound("Runtime not found.");
    return runtime;
  }

  async createRuntime(input: { slug: string; userId?: string; localService?: string }): Promise<RuntimeRegistration> {
    const state = await this.store.read();
    const slug = normalizeSlug(input.slug);
    if (state.runtimes.some((runtime) => runtime.slug === slug && runtime.status !== "revoked")) {
      throw conflict(`Slug is already reserved: ${slug}`);
    }
    const now = new Date().toISOString();
    const hostname = `${slug}.${this.config.rootDomain}`;
    const localService = normalizeLocalService(input.localService ?? this.config.runtimeLocalService);
    const provisioned = await this.tunnels.provision({ slug, hostname, localService });
    const runtime: RuntimeRegistration = {
      id: id("rt"),
      userId: input.userId ?? "local-dev-user",
      slug,
      hostname,
      publicUrl: `https://${hostname}`,
      tunnelId: provisioned.tunnelId,
      tunnelName: provisioned.tunnelName,
      tunnelTarget: provisioned.tunnelTarget,
      tunnelToken: provisioned.tunnelToken,
      dnsRecordId: provisioned.dnsRecordId,
      localService,
      status: "provisioned",
      createdAt: now,
      updatedAt: now
    };
    state.runtimes.push(runtime);
    await this.store.write(state);
    return runtime;
  }

  async rotateTunnelToken(runtimeId: string): Promise<RuntimeRegistration> {
    const state = await this.store.read();
    const runtime = state.runtimes.find((item) => item.id === runtimeId || item.slug === runtimeId);
    if (!runtime) throw notFound("Runtime not found.");
    const token = await this.tunnels.rotateToken({ tunnelId: runtime.tunnelId, tunnelName: runtime.tunnelName });
    runtime.tunnelToken = token;
    runtime.lastTokenRotatedAt = new Date().toISOString();
    runtime.updatedAt = runtime.lastTokenRotatedAt;
    await this.store.write(state);
    return runtime;
  }

  async connectionBundle(runtimeId: string): Promise<{
    runtimeId: string;
    publicUrl: string;
    mcpUrl: string;
    tunnelId: string;
    tunnelName: string;
    tunnelToken: string;
    cloudflaredCommand: string[];
    env: Record<string, string>;
  }> {
    const runtime = await this.getRuntime(runtimeId);
    return {
      runtimeId: runtime.id,
      publicUrl: runtime.publicUrl,
      mcpUrl: `${runtime.publicUrl}/mcp`,
      tunnelId: runtime.tunnelId,
      tunnelName: runtime.tunnelName,
      tunnelToken: runtime.tunnelToken,
      cloudflaredCommand: ["cloudflared", "tunnel", "--no-autoupdate", "run", "--token", runtime.tunnelToken],
      env: {
        DEVRUNTIME_PUBLIC_URL: runtime.publicUrl,
        DEVRUNTIME_OAUTH_ISSUER: "https://auth.devruntime.dev",
        DEVRUNTIME_MCP_RESOURCE: `${runtime.publicUrl}/mcp`
      }
    };
  }
}

export function redactedRuntime(runtime: RuntimeRegistration): RuntimeRegistration & { tunnelToken: string } {
  return {
    ...runtime,
    tunnelToken: runtime.tunnelToken ? "<redacted>" : ""
  };
}

export function redactedRuntimes(runtimes: RuntimeRegistration[]): Array<RuntimeRegistration & { tunnelToken: string }> {
  return runtimes.map(redactedRuntime);
}

export function normalizeSlug(input: string): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/.test(slug)) {
    throw badRequest("Slug must be 3-63 lowercase letters, numbers, or dashes, and cannot start or end with a dash.");
  }
  return slug;
}

function normalizeLocalService(input: string): string {
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol)) throw badRequest("Local service must be an http or https URL.");
  if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname)) throw badRequest("Local service must point at loopback.");
  return url.href.replace(/\/$/, "");
}

function id(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

export function notFound(message: string): HttpError {
  return new HttpError(404, message);
}

export function conflict(message: string): HttpError {
  return new HttpError(409, message);
}

export function badRequest(message: string): HttpError {
  return new HttpError(400, message);
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export function controlPlaneStaticRoot(importMetaUrl: string): string {
  return path.resolve(path.dirname(new URL(importMetaUrl).pathname), "../../client");
}
