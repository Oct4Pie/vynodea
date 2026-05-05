import type { ConnectionBundle, ConnectorTargetUpdate, ControlPlaneRuntimeConfig, ControlPlaneSummary, RuntimeRegistration } from "./types.js";
import type { RuntimeRepository } from "./repository.js";

export class ControlPlaneService {
  constructor(
    private readonly config: ControlPlaneRuntimeConfig,
    private readonly repository: RuntimeRepository
  ) {}

  async summary(userId: string): Promise<ControlPlaneSummary> {
    return {
      rootDomain: this.config.rootDomain,
      runtimeDomain: runtimeDomain(this.config.rootDomain),
      publicBaseUrl: this.config.publicBaseUrl,
      runtimeLocalService: this.config.runtimeLocalService,
      routing: {
        defaultMode: "worker-dispatch",
        runtimeWildcard: `*.${runtimeDomain(this.config.rootDomain)}`,
        runtimeRoute: `*.${runtimeDomain(this.config.rootDomain)}/*`,
        connectorTarget: "quick-trycloudflare",
        byoCloudflareMode: "optional"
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
    const activeForUser = (await this.repository.listRuntimesForUser(input.userId)).filter((runtime) => runtime.status !== "revoked").length;
    if (activeForUser >= this.config.maxRuntimesPerUser) {
      throw new HttpError(429, `Runtime limit reached (${activeForUser}/${this.config.maxRuntimesPerUser}). Delete or revoke an unused runtime before creating another.`);
    }
    const now = new Date().toISOString();
    const hostname = `${slug}.${runtimeDomain(this.config.rootDomain)}`;
    const localService = normalizeLocalService(input.localService ?? this.config.runtimeLocalService);
    const connectorToken = connectorTokenFor(slug);
    const runtime: RuntimeRegistration = {
      id: id("rt"),
      userId: input.userId,
      slug,
      hostname,
      publicUrl: `https://${hostname}`,
      connectorTokenHash: await hashSecret(connectorToken),
      localService,
      status: "reserved",
      createdAt: now,
      updatedAt: now
    };
    await this.repository.createRuntime(runtime);
    return runtime;
  }

  async rotateConnectorToken(userId: string, runtimeIdOrSlug: string): Promise<ConnectionBundle> {
    const runtime = await this.getRuntime(userId, runtimeIdOrSlug);
    return this.issueConnectionBundle(runtime);
  }

  async connectionBundle(userId: string, runtimeIdOrSlug: string): Promise<ConnectionBundle> {
    const runtime = await this.getRuntime(userId, runtimeIdOrSlug);
    return this.issueConnectionBundle(runtime);
  }

  private async issueConnectionBundle(runtime: RuntimeRegistration): Promise<ConnectionBundle> {
    const token = connectorTokenFor(runtime.slug);
    const now = new Date().toISOString();
    const next: RuntimeRegistration = {
      ...runtime,
      connectorTokenHash: await hashSecret(token),
      updatedAt: now
    };
    await this.repository.updateRuntime(next);
    const connectorRegistrationEndpoint = `${this.config.publicBaseUrl}/api/connectors/${runtime.slug}/target`;
    return {
      runtimeId: runtime.id,
      slug: runtime.slug,
      publicUrl: runtime.publicUrl,
      mcpUrl: `${runtime.publicUrl}/mcp`,
      connectorToken: token,
      connectorRegistrationEndpoint,
      vynodeaCommand: [
        "vynodea",
        "expose",
        "cloudflare",
        "--quick",
        "--auth",
        "central",
        "--public-url",
        runtime.publicUrl,
        "--register",
        this.config.publicBaseUrl,
        "--connector-token",
        token
      ],
      env: {
        VYNODEA_PUBLIC_URL: runtime.publicUrl,
        VYNODEA_OAUTH_ENABLED: "true",
        VYNODEA_OAUTH_MODE: "central",
        VYNODEA_OAUTH_ISSUER: this.config.mcpOAuth.issuer,
        VYNODEA_OAUTH_JWKS_URI: `${this.config.mcpOAuth.issuer}/oauth/jwks`,
        VYNODEA_MCP_RESOURCE: `${runtime.publicUrl}/mcp`
      }
    };
  }

  async updateConnectorTarget(input: { slug: string; connectorToken: string; targetUrl: string }): Promise<ConnectorTargetUpdate> {
    const slug = normalizeSlug(input.slug);
    const runtime = await this.repository.findActiveRuntimeBySlug(slug);
    if (!runtime) throw notFound("Runtime connector not found.");
    if ((await hashSecret(input.connectorToken)) !== runtime.connectorTokenHash) {
      throw new HttpError(401, "Invalid connector token.");
    }
    const targetUrl = normalizeConnectorTargetUrl(input.targetUrl);
    const now = new Date().toISOString();
    const next: RuntimeRegistration = {
      ...runtime,
      targetUrl,
      targetUpdatedAt: now,
      status: "connected",
      updatedAt: now,
      lastError: undefined
    };
    await this.repository.updateRuntime(next);
    return { runtime: next, targetUrl };
  }
}

export function redactedRuntime(runtime: RuntimeRegistration): RuntimeRegistration & { connectorTokenHash: string } {
  return {
    ...runtime,
    connectorTokenHash: runtime.connectorTokenHash ? "<redacted>" : ""
  };
}

export function redactedRuntimes(runtimes: RuntimeRegistration[]): Array<RuntimeRegistration & { connectorTokenHash: string }> {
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
  if (isReservedRuntimeSlug(slug)) {
    throw badRequest(`Slug is reserved: ${slug}`);
  }
  return slug;
}

function normalizeLocalService(input: string): string {
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol)) throw badRequest("Local service must be an http or https URL.");
  if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname)) throw badRequest("Local service must point at loopback.");
  return url.href.replace(/\/$/, "");
}

export function normalizeConnectorTargetUrl(input: string): string {
  const url = new URL(input);
  if (url.protocol !== "https:") throw badRequest("Connector target must be an https URL.");
  if (url.pathname !== "/" && url.pathname !== "") throw badRequest("Connector target must be an origin, not a URL path.");
  if (!url.hostname.endsWith(".trycloudflare.com")) {
    throw badRequest("Hosted runtime connectors currently accept Cloudflare quick tunnel targets ending in .trycloudflare.com.");
  }
  url.pathname = "";
  url.search = "";
  url.hash = "";
  return url.href.replace(/\/$/, "");
}

export function runtimeDomain(rootDomainValue: string): string {
  return rootDomainValue.replace(/^\*\./, "").replace(/\.$/, "");
}

export function isReservedRuntimeSlug(slug: string): boolean {
  return RESERVED_RUNTIME_SLUGS.has(slug);
}

const RESERVED_RUNTIME_SLUGS = new Set(["admin", "api", "app", "auth", "blog", "cdn", "dashboard", "docs", "email", "ftp", "help", "mail", "mcp", "oauth", "rt", "ssh", "status", "support", "www"]);

function connectorTokenFor(slug: string): string {
  return `vyn_rt_${slug}_${crypto.randomUUID().replaceAll("-", "")}`;
}

async function hashSecret(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return `sha256:${base64Url(new Uint8Array(digest))}`;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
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
