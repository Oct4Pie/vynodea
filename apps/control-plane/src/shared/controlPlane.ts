// SPDX-License-Identifier: Apache-2.0
import type { ConnectionBundle, ConnectorTargetUpdate, ControlPlaneRuntimeConfig, ControlPlaneSummary, RemoteCapacity, RuntimeRegistration } from "./types.js";
import type { RuntimeRepository } from "./repository.js";
import { isReservedSlug as isReservedRuntimeSlug, SLUG_REGEX, generateId as id } from "@vynodea/shared";
import { z } from "zod/v4";

const runtimeTargetHealthSchema = z.object({
  ok: z.literal(true),
  challenge: z.string()
});

const legacyConnectorTokenHashesSchema = z.array(z.string());

export class ControlPlaneService {
  constructor(
    private readonly config: ControlPlaneRuntimeConfig,
    private readonly repository: RuntimeRepository
  ) {}

  async summary(userId: string): Promise<ControlPlaneSummary> {
    const runtimeBaseDomain = runtimeDomain(this.config.rootDomain);
    const runtimeSuffix = runtimeHostnameSuffix(this.config.runtimeSubdomain);
    return {
      rootDomain: this.config.rootDomain,
      runtimeDomain: runtimeBaseDomain,
      publicBaseUrl: this.config.publicBaseUrl,
      runtimeLocalService: this.config.runtimeLocalService,
      maxRuntimesPerUser: this.config.maxRuntimesPerUser,
      maxRemoteRuntimes: this.config.maxRemoteRuntimes,
      remoteCapacity: await this.remoteCapacity(),
      routing: {
        defaultMode: "worker-dispatch",
        runtimeWildcard: runtimeSuffix ? `*-${runtimeSuffix}.${runtimeBaseDomain}` : `*.${runtimeBaseDomain}`,
        runtimeRoute: `*.${runtimeBaseDomain}/*`,
        connectorTarget: "quick-trycloudflare",
        byoCloudflareMode: "optional"
      },
      runtimes: await this.repository.listRuntimesForUser(userId)
    };
  }

  async listRuntimes(userId: string): Promise<RuntimeRegistration[]> {
    return this.repository.listRuntimesForUser(userId);
  }

  async remoteCapacity(input: { slug?: string } = {}): Promise<RemoteCapacity> {
    const active = await this.repository.countActiveRuntimes();
    const max = normalizeCapacityLimit(this.config.maxRemoteRuntimes);
    const reserved = input.slug ? await this.findActiveRuntimeBySlugForCapacity(input.slug) : undefined;
    const available = Boolean(reserved) || active < max;
    const reason: RemoteCapacity["reason"] = reserved ? "reserved" : available ? "available" : "global_limit";
    const fallbackCommand = "vynodea tunnel cloudflare --quick --bootstrap-secret <secret>";
    const message = available
      ? reserved
        ? "This remote runtime is already reserved and can reconnect."
        : `Vynodea Remote has capacity (${active}/${max} remote slots in use).`
      : `Vynodea Remote is at capacity (${active}/${max} remote slots in use). Revoke unused Remote runtimes to free slots, or use your own Cloudflare account or a temporary Cloudflare quick tunnel instead.`;
    return {
      available,
      active,
      max,
      reason,
      message,
      fallbackCommand
    };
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
    const capacity = await this.remoteCapacity();
    if (!capacity.available) {
      throw new HttpError(429, `${capacity.message} Try \`${capacity.fallbackCommand}\` for a short-lived URL, or \`vynodea tunnel cloudflare --hostname <hostname> --bootstrap-secret <secret>\` for a durable custom domain.`);
    }
    const activeForUser = (await this.repository.listRuntimesForUser(input.userId)).filter((runtime) => runtime.status !== "revoked").length;
    if (activeForUser >= this.config.maxRuntimesPerUser) {
      throw new HttpError(429, `Runtime limit reached (${activeForUser}/${this.config.maxRuntimesPerUser}). Delete or revoke an unused runtime before creating another.`);
    }
    const now = new Date().toISOString();
    const hostname = runtimeHostname(this.config.rootDomain, slug, this.config.runtimeSubdomain);
    const localService = normalizeLocalService(input.localService ?? this.config.runtimeLocalService);
    const runtime: RuntimeRegistration = {
      id: id("rt"),
      userId: input.userId,
      slug,
      hostname,
      publicUrl: `https://${hostname}`,
      connectorTokenHash: "",
      localService,
      status: "reserved",
      createdAt: now,
      updatedAt: now
    };
    await this.repository.createRuntime(runtime);
    return runtime;
  }

  async revokeRuntime(userId: string, runtimeIdOrSlug: string): Promise<RuntimeRegistration> {
    const runtime = await this.getRuntime(userId, runtimeIdOrSlug);
    if (runtime.status === "revoked") throw badRequest("Runtime is already revoked.");
    const now = new Date().toISOString();
    const next: RuntimeRegistration = {
      ...runtime,
      status: "revoked",
      targetUrl: undefined,
      targetUpdatedAt: undefined,
      updatedAt: now
    };
    await this.repository.updateRuntime(next);
    return next;
  }

  async isSlugAvailable(slug: string): Promise<boolean> {
    const normalized = normalizeSlug(slug);
    if (isReservedRuntimeSlug(normalized)) return false;
    const existing = await this.repository.findActiveRuntimeBySlug(normalized);
    return !existing;
  }

  async updateRuntimeLocalService(userId: string, runtimeIdOrSlug: string, localService: string): Promise<RuntimeRegistration> {
    const runtime = await this.getRuntime(userId, runtimeIdOrSlug);
    if (runtime.status === "revoked") throw badRequest("Cannot update a revoked runtime.");
    const normalized = normalizeLocalService(localService);
    const now = new Date().toISOString();
    const next: RuntimeRegistration = { ...runtime, localService: normalized, updatedAt: now };
    await this.repository.updateRuntime(next);
    return next;
  }

  async rotateConnectorToken(userId: string, runtimeIdOrSlug: string): Promise<ConnectionBundle> {
    const runtime = await this.getRuntime(userId, runtimeIdOrSlug);
    return this.issueConnectionBundle(runtime, { revokeExisting: true });
  }

  async connectionBundle(userId: string, runtimeIdOrSlug: string): Promise<ConnectionBundle> {
    const runtime = await this.getRuntime(userId, runtimeIdOrSlug);
    return this.issueConnectionBundle(runtime, { revokeExisting: false });
  }

  private async issueConnectionBundle(runtime: RuntimeRegistration, options: { revokeExisting: boolean }): Promise<ConnectionBundle> {
    const token = connectorTokenFor(runtime.slug);
    const tokenHash = await hashSecret(token);
    const now = new Date().toISOString();
    if (options.revokeExisting) {
      await this.repository.revokeRuntimeConnectorTokens(runtime.id, now);
      await this.repository.updateRuntime({ ...runtime, connectorTokenHash: "", updatedAt: now });
    }
    await this.repository.createRuntimeConnectorToken({
      tokenHash,
      runtimeId: runtime.id,
      createdAt: now,
      lastUsedAt: null,
      revokedAt: null
    });
    const connectorRegistrationEndpoint = `${this.config.publicBaseUrl}/api/connectors/${runtime.slug}/target`;
    return {
      runtimeId: runtime.id,
      slug: runtime.slug,
      publicUrl: runtime.publicUrl,
      mcpUrl: `${runtime.publicUrl}/mcp`,
      connectorToken: token,
      connectorRegistrationEndpoint,
      vynodeaCommand: ["vynodea", "remote", "connect"],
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
    const runtime = await this.authenticateConnector({ slug: input.slug, connectorToken: input.connectorToken });
    const targetUrl = normalizeConnectorTargetUrl(input.targetUrl);

    // Handshake: verify the target is a legitimate Vynodea MCP runtime,
    // not an arbitrary service tunnelled through Vynodea's infrastructure.
    if (!this.config.skipConnectorHandshake) {
      await verifyRuntimeTarget(targetUrl);
    }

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

  async authenticateConnector(input: { slug: string; connectorToken: string }): Promise<RuntimeRegistration> {
    const slug = normalizeSlug(input.slug);
    const runtime = await this.repository.findActiveRuntimeBySlug(slug);
    if (!runtime) throw notFound("Runtime connector not found.");
    const tokenHash = await hashSecret(input.connectorToken);
    const token = await this.repository.findRuntimeConnectorToken(runtime.id, tokenHash);
    const legacyToken = legacyConnectorTokenHashes(runtime).includes(tokenHash);
    if (!token && !legacyToken) {
      throw new HttpError(401, "Invalid connector token.");
    }
    const now = new Date().toISOString();
    if (token) await this.repository.markRuntimeConnectorTokenUsed(tokenHash, now);
    else {
      await this.repository.createRuntimeConnectorToken({
        tokenHash,
        runtimeId: runtime.id,
        createdAt: runtime.createdAt,
        lastUsedAt: now,
        revokedAt: null
      });
    }
    return runtime;
  }

  private async findActiveRuntimeBySlugForCapacity(slug: string): Promise<RuntimeRegistration | undefined> {
    try {
      return this.repository.findActiveRuntimeBySlug(normalizeSlug(slug));
    } catch {
      return undefined;
    }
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
  if (!SLUG_REGEX.test(slug)) {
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

async function verifyRuntimeTarget(targetUrl: string): Promise<void> {
  const healthUrl = `${targetUrl}/health`;
  const challenge = `vynodea-connector-challenge-${crypto.randomUUID()}`;
  let response: Response;
  try {
    response = await fetch(healthUrl, {
      method: "GET",
      headers: { "x-vynodea-connector-challenge": challenge },
      signal: AbortSignal.timeout(10_000)
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new HttpError(400, `Connector target health check failed: could not reach ${healthUrl} (${detail}). Ensure the Vynodea runtime is running and the Cloudflare tunnel is active.`);
  }
  if (!response.ok) {
    throw new HttpError(400, `Connector target health check failed: ${healthUrl} returned HTTP ${response.status}. This tunnel must point to a running Vynodea runtime, not an arbitrary service.`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new HttpError(400, `Connector target health check failed: ${healthUrl} did not return valid JSON. Only Vynodea runtimes can be registered as connector targets.`);
  }
  const health = runtimeTargetHealthSchema.safeParse(body);
  if (!health.success) {
    throw new HttpError(400, `Connector target health check failed: ${healthUrl} did not confirm a running Vynodea runtime. This tunnel cannot be used for non-Vynodea services.`);
  }
  if (health.data.challenge !== challenge) {
    throw new HttpError(400, `Connector target handshake failed: ${healthUrl} did not echo the connector challenge. The tunnel target is not a genuine Vynodea runtime.`);
  }
}

export function runtimeDomain(rootDomainValue: string): string {
  const root = rootDomainValue.replace(/^\*\./, "").replace(/\.$/, "");
  return root;
}

export function runtimeHostname(rootDomainValue: string, slug: string, runtimeSubdomain = "rt"): string {
  const root = runtimeDomain(rootDomainValue);
  const suffix = runtimeHostnameSuffix(runtimeSubdomain);
  return suffix ? `${slug}-${suffix}.${root}` : `${slug}.${root}`;
}

export function runtimeHostnameSuffix(runtimeSubdomain = "rt"): string {
  return runtimeSubdomain.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
}

export { isReservedRuntimeSlug };

function connectorTokenFor(slug: string): string {
  return `vyn_rt_${slug}_${crypto.randomUUID().replaceAll("-", "")}`;
}

function legacyConnectorTokenHashes(runtime: RuntimeRegistration): string[] {
  const value = runtime.connectorTokenHash.trim();
  if (!value) return [];
  if (!value.startsWith("[")) return [value];
  try {
    const parsed = legacyConnectorTokenHashesSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : [];
  } catch {
    return [value];
  }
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

function normalizeCapacityLimit(value: number): number {
  if (!Number.isFinite(value)) return Number.MAX_SAFE_INTEGER;
  return Math.max(0, Math.floor(value));
}
