import type { ConnectionBundle, ControlPlaneRuntimeConfig, ControlPlaneSummary, RuntimeRegistration, TunnelProvider } from "./types.js";
import type { RuntimeRepository } from "./repository.js";

export class ControlPlaneService {
  constructor(
    private readonly config: ControlPlaneRuntimeConfig,
    private readonly tunnels: TunnelProvider,
    private readonly repository: RuntimeRepository
  ) {}

  async summary(userId: string): Promise<ControlPlaneSummary> {
    const used = await this.repository.countActiveRuntimes();
    return {
      cloudflareMode: this.config.cloudflare.mode,
      rootDomain: this.config.rootDomain,
      publicBaseUrl: this.config.publicBaseUrl,
      runtimeLocalService: this.config.runtimeLocalService,
      managedTunnelCapacity: {
        defaultMode: "managed",
        limit: this.config.managedTunnelLimit,
        used,
        available: Math.max(this.config.managedTunnelLimit - used, 0),
        fallback: "user-owned-cloudflare"
      },
      runtimes: await this.repository.listRuntimesForUser(userId)
    };
  }

  async listRuntimes(userId: string): Promise<RuntimeRegistration[]> {
    return this.repository.listRuntimesForUser(userId);
  }

  async getRuntime(userId: string, runtimeIdOrSlug: string): Promise<RuntimeRegistration> {
    const runtime = await this.repository.findRuntimeForUser(userId, runtimeIdOrSlug);
    if (!runtime) throw notFound("Runtime not found.");
    return runtime;
  }

  async createRuntime(input: { slug: string; userId: string; localService?: string }): Promise<RuntimeRegistration> {
    const slug = normalizeSlug(input.slug);
    const existing = await this.repository.findActiveRuntimeBySlug(slug);
    if (existing) throw conflict(`Slug is already reserved: ${slug}`);
    await this.assertManagedTunnelCapacity();
    const now = new Date().toISOString();
    const hostname = `${slug}.${this.config.rootDomain}`;
    const localService = normalizeLocalService(input.localService ?? this.config.runtimeLocalService);
    const provisioned = await this.tunnels.provision({ slug, hostname, localService });
    const runtime: RuntimeRegistration = {
      id: id("rt"),
      userId: input.userId,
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
    await this.repository.createRuntime(runtime);
    return runtime;
  }

  private async assertManagedTunnelCapacity(): Promise<void> {
    const used = await this.repository.countActiveRuntimes();
    if (used < this.config.managedTunnelLimit) return;
    throw new HttpError(
      429,
      `Managed Cloudflare tunnel capacity is full (${used}/${this.config.managedTunnelLimit}). DevRuntime cannot afford more managed tunnels on this control plane right now; use user-owned Cloudflare tunnel mode instead.`
    );
  }

  async rotateTunnelToken(userId: string, runtimeIdOrSlug: string): Promise<RuntimeRegistration> {
    const runtime = await this.getRuntime(userId, runtimeIdOrSlug);
    const token = await this.tunnels.rotateToken({ tunnelId: runtime.tunnelId, tunnelName: runtime.tunnelName });
    const now = new Date().toISOString();
    const next: RuntimeRegistration = {
      ...runtime,
      tunnelToken: token,
      lastTokenRotatedAt: now,
      updatedAt: now
    };
    await this.repository.updateRuntime(next);
    return next;
  }

  async connectionBundle(userId: string, runtimeIdOrSlug: string): Promise<ConnectionBundle> {
    const runtime = await this.getRuntime(userId, runtimeIdOrSlug);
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
        DEVRUNTIME_OAUTH_ENABLED: "true",
        DEVRUNTIME_OAUTH_MODE: "central",
        DEVRUNTIME_OAUTH_ISSUER: this.config.mcpOAuth.issuer,
        DEVRUNTIME_OAUTH_JWKS_URI: `${this.config.mcpOAuth.issuer}/oauth/jwks`,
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
