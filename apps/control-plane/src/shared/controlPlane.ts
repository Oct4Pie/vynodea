// SPDX-License-Identifier: Apache-2.0
import type { ConnectionBundle, ConnectorTargetUpdate, ControlPlaneRuntimeConfig, ControlPlaneSummary, RemoteCapacity, RuntimeRegistration } from "./types.js";
import type { AuthRepository, RuntimeRepository, ServiceRepository } from "./repository.js";
import {
  CONNECTOR_STALE_AFTER_MS,
  connectorRoutes,
  isReservedSlug as isReservedRuntimeSlug,
  normalizeSetupCode,
  oauthPaths,
  routeUrl,
  runtimeHealthSchema,
  runtimePaths,
  SLUG_REGEX,
  generateId as id,
  type ConnectorRuntime,
  type SetupExchange
} from "@vynodea/shared";

export const REVOKED_SLUG_COOLDOWN_MS = 90 * 24 * 60 * 60 * 1000;
export const SETUP_CODE_TTL_MS = 10 * 60 * 1000;

export class ControlPlaneService {
  constructor(
    private readonly config: ControlPlaneRuntimeConfig,
    private readonly repository: RuntimeRepository & Pick<AuthRepository, "findUserById"> & Pick<ServiceRepository, "getServiceSettings">
  ) {}

  async summary(userId: string): Promise<ControlPlaneSummary> {
    const runtimeBaseDomain = runtimeDomain(this.config.rootDomain);
    const runtimeSuffix = runtimeHostnameSuffix(this.config.runtimeSubdomain);
    return {
      rootDomain: this.config.rootDomain,
      runtimeDomain: runtimeBaseDomain,
      publicBaseUrl: this.config.publicBaseUrl,
      runtimeLocalService: this.config.runtimeLocalService,
      maxRuntimesPerUser: await this.runtimeLimit(),
      maxRemoteRuntimes: this.config.maxRemoteRuntimes,
      remoteCapacity: await this.remoteCapacity(),
      routing: {
        defaultMode: "worker-dispatch",
        runtimeWildcard: runtimeSuffix ? `*-${runtimeSuffix}.${runtimeBaseDomain}` : `*.${runtimeBaseDomain}`,
        runtimeRoute: `*.${runtimeBaseDomain}/*`,
        connectorTarget: "quick-trycloudflare",
        byoCloudflareMode: "optional"
      },
      runtimes: await this.listRuntimes(userId)
    };
  }

  async listRuntimes(userId: string): Promise<RuntimeRegistration[]> {
    return (await this.repository.listRuntimesForUser(userId)).map((runtime) => withLiveness(runtime));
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
    return withLiveness(runtime);
  }

  async createRuntime(input: { slug: string; userId: string; localService?: string }): Promise<RuntimeRegistration> {
    const slug = normalizeSlug(input.slug);
    const existing = await this.repository.findActiveRuntimeBySlug(slug);
    if (existing) throw conflict(`Slug is already reserved: ${slug}`);
    if (await this.slugInCooldown(slug, input.userId)) throw conflict(`Slug was released recently and is not available yet: ${slug}`);
    const capacity = await this.remoteCapacity();
    if (!capacity.available) {
      throw new HttpError(429, `${capacity.message} Try \`${capacity.fallbackCommand}\` for a short-lived URL, or \`vynodea tunnel cloudflare --hostname <hostname> --bootstrap-secret <secret>\` for a durable custom domain.`);
    }
    const activeForUser = (await this.repository.listRuntimesForUser(input.userId)).filter((runtime) => runtime.status !== "revoked").length;
    const limit = await this.runtimeLimit();
    if (activeForUser >= limit) {
      throw new HttpError(429, `Runtime limit reached (${activeForUser}/${limit}). Delete or revoke an unused runtime before creating another.`);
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
      lastError: undefined,
      updatedAt: now
    };
    await this.repository.updateRuntime(next);
    await this.repository.revokeRuntimeConnectorTokens(runtime.id, now);
    await this.repository.revokeMcpOAuthRefreshTokensForRuntime(runtime.id, now);
    return next;
  }

  async isSlugAvailable(slug: string, userId?: string): Promise<boolean> {
    const normalized = normalizeSlug(slug);
    if (isReservedRuntimeSlug(normalized)) return false;
    const existing = await this.repository.findActiveRuntimeBySlug(normalized);
    if (existing) return false;
    return !(await this.slugInCooldown(normalized, userId));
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
    if (runtime.status === "revoked") throw badRequest("Cannot rotate the token of a revoked runtime.");
    return this.issueConnectionBundle(runtime, { revokeExisting: true });
  }

  // A one-time code that links one computer to this runtime. The connector token is only
  // issued when the code is exchanged, so an unused code leaves nothing behind.
  async createSetupCode(userId: string, runtimeIdOrSlug: string, challenge?: string): Promise<{ code: string; expiresAt: string }> {
    const runtime = await this.getRuntime(userId, runtimeIdOrSlug);
    if (runtime.status === "revoked") throw badRequest("Runtime is revoked.");
    const code = newSetupCode();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + SETUP_CODE_TTL_MS).toISOString();
    await this.repository.createSetupCode({
      codeHash: await hashSecret(normalizeSetupCode(code)),
      userId,
      runtimeId: runtime.id,
      challenge: challenge ?? null,
      createdAt: now.toISOString(),
      expiresAt
    });
    return { code, expiresAt };
  }

  async exchangeSetupCode(code: string, verifier?: string): Promise<SetupExchange> {
    const used = await this.repository.consumeSetupCode(await hashSecret(normalizeSetupCode(code)), new Date().toISOString());
    if (!used) throw new HttpError(400, "That setup code is not valid or has expired. Get a new one from the setup page.");
    if (used.challenge && (!verifier || (await sha256Base64Url(verifier)) !== used.challenge)) {
      throw new HttpError(400, "That setup code belongs to another login. Get a new one from the setup page.");
    }
    const runtime = await this.repository.findRuntimeForUser(used.userId, used.runtimeId);
    if (!runtime || runtime.status === "revoked") throw new HttpError(400, "That runtime no longer exists.");
    const bundle = await this.issueConnectionBundle(runtime, { revokeExisting: false });
    return { runtimeId: bundle.runtimeId, slug: bundle.slug, publicUrl: bundle.publicUrl, mcpUrl: bundle.mcpUrl, connectorToken: bundle.connectorToken };
  }

  async connectionBundle(userId: string, runtimeIdOrSlug: string): Promise<ConnectionBundle> {
    const runtime = await this.getRuntime(userId, runtimeIdOrSlug);
    if (runtime.status === "revoked") throw badRequest("Runtime is revoked.");
    return this.issueConnectionBundle(runtime, { revokeExisting: false });
  }

  private async issueConnectionBundle(runtime: RuntimeRegistration, options: { revokeExisting: boolean }): Promise<ConnectionBundle> {
    const token = connectorTokenFor(runtime.slug);
    const tokenHash = await hashSecret(token);
    const now = new Date().toISOString();
    if (options.revokeExisting) await this.repository.revokeRuntimeConnectorTokens(runtime.id, now);
    await this.repository.createRuntimeConnectorToken({
      tokenHash,
      runtimeId: runtime.id,
      createdAt: now,
      lastUsedAt: null,
      revokedAt: null
    });
    const connectorRegistrationEndpoint = routeUrl(this.config.publicBaseUrl, connectorRoutes.target, { params: { slug: runtime.slug } }).href;
    return {
      runtimeId: runtime.id,
      slug: runtime.slug,
      publicUrl: runtime.publicUrl,
      mcpUrl: `${runtime.publicUrl}${runtimePaths.mcp}`,
      connectorToken: token,
      connectorRegistrationEndpoint,
      vynodeaCommand: ["vynodea", "remote", "connect"],
      env: {
        VYNODEA_PUBLIC_URL: runtime.publicUrl,
        VYNODEA_OAUTH_ENABLED: "true",
        VYNODEA_OAUTH_MODE: "central",
        VYNODEA_OAUTH_ISSUER: this.config.mcpOAuth.issuer,
        VYNODEA_OAUTH_JWKS_URI: `${this.config.mcpOAuth.issuer}${oauthPaths.jwks}`,
        VYNODEA_MCP_RESOURCE: `${runtime.publicUrl}${runtimePaths.mcp}`,
        VYNODEA_CENTRAL_RUNTIME_ID: runtime.id
      }
    };
  }

  private async runtimeLimit(): Promise<number> {
    return (await this.repository.getServiceSettings()).maxRuntimesPerUser ?? this.config.maxRuntimesPerUser;
  }

  async updateConnectorTarget(input: { slug: string; connectorToken: string; targetUrl: string }): Promise<ConnectorTargetUpdate> {
    // The runtime timestamp records heartbeats. Avoid writing the token's last-use
    // timestamp twice on every check-in. Other connector actions still record it.
    let runtime = await this.authenticateConnector(input, false);
    const targetUrl = normalizeConnectorTargetUrl(input.targetUrl, this.config.testConnectorTargetOrigins);

    const heartbeat = runtime.targetUrl === targetUrl && runtime.status === "connected";
    if (!this.config.skipConnectorHandshake) {
      await verifyRuntimeTarget(targetUrl, input.connectorToken);
      // The handshake can take seconds. Check again, so a runtime revoked or unlinked meanwhile
      // isn't written back as connected.
      runtime = await this.authenticateConnector(input, false);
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
    if (heartbeat) {
      if (!(await this.repository.refreshConnector(runtime.id, targetUrl, now))) {
        throw new HttpError(409, "Connector target changed during the heartbeat.");
      }
    } else {
      await this.repository.updateRuntime(next);
    }
    return { runtime: next, targetUrl, targetChanged: !heartbeat };
  }

  async connectorRuntime(input: { slug: string; connectorToken: string }): Promise<ConnectorRuntime> {
    return connectorRuntimeView(withLiveness(await this.authenticateConnector(input)));
  }

  async authenticateConnector(input: { slug: string; connectorToken: string }, recordUsage = true): Promise<RuntimeRegistration> {
    const slug = normalizeSlug(input.slug);
    const runtime = await this.repository.findActiveRuntimeBySlug(slug);
    if (!runtime) throw notFound("Runtime connector not found.");
    const tokenHash = await hashSecret(input.connectorToken);
    const token = await this.repository.findRuntimeConnectorToken(runtime.id, tokenHash);
    if (!token) throw new HttpError(401, "Invalid connector token.");
    const owner = await this.repository.findUserById(runtime.userId);
    if (owner?.suspendedAt) throw new HttpError(403, "This account is suspended.");
    if (recordUsage) await this.repository.markRuntimeConnectorTokenUsed(tokenHash, new Date().toISOString());
    return runtime;
  }

  // A revoked slug stays with its previous owner for a while so its URL cannot be picked up by someone else.
  private async slugInCooldown(slug: string, userId: string | undefined): Promise<boolean> {
    const previous = await this.repository.findLatestRuntimeBySlug(slug);
    if (!previous || previous.status !== "revoked") return false;
    if (userId && previous.userId === userId) return false;
    return Date.now() - Date.parse(previous.updatedAt) < REVOKED_SLUG_COOLDOWN_MS;
  }

  private async findActiveRuntimeBySlugForCapacity(slug: string): Promise<RuntimeRegistration | undefined> {
    try {
      return await this.repository.findActiveRuntimeBySlug(normalizeSlug(slug));
    } catch {
      return undefined;
    }
  }
}

export function connectorRuntimeView(runtime: RuntimeRegistration): ConnectorRuntime {
  return {
    runtimeId: runtime.id,
    slug: runtime.slug,
    publicUrl: runtime.publicUrl,
    mcpUrl: `${runtime.publicUrl}${runtimePaths.mcp}`,
    status: runtime.status,
    targetUpdatedAt: runtime.targetUpdatedAt,
    lastError: runtime.lastError
  };
}

export function connectorIsStale(runtime: RuntimeRegistration, now = Date.now()): boolean {
  if (runtime.status !== "connected" || !runtime.targetUpdatedAt) return false;
  return now - Date.parse(runtime.targetUpdatedAt) > CONNECTOR_STALE_AFTER_MS;
}

export function withLiveness(runtime: RuntimeRegistration, now = Date.now()): RuntimeRegistration {
  if (!connectorIsStale(runtime, now)) return runtime;
  return { ...runtime, status: "error", lastError: `No connector heartbeat since ${runtime.targetUpdatedAt}.` };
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

export function normalizeConnectorTargetUrl(input: string, testOrigins: readonly string[] = []): string {
  const url = new URL(input);
  if (testOrigins.includes(url.origin)) return url.origin;
  if (url.protocol !== "https:") throw badRequest("Connector target must be an https URL.");
  if (url.pathname !== "/" && url.pathname !== "") throw badRequest("Connector target must be an origin, not a URL path.");
  if (url.username || url.password || url.port) throw badRequest("Connector target must be a plain https origin.");
  if (!url.hostname.endsWith(".trycloudflare.com")) {
    throw badRequest("Hosted runtime connectors currently accept Cloudflare quick tunnel targets ending in .trycloudflare.com.");
  }
  return url.origin;
}

async function verifyRuntimeTarget(targetUrl: string, connectorToken: string): Promise<void> {
  const healthUrl = `${targetUrl}${runtimePaths.health}`;
  const challenge = `vynodea-connector-challenge-${crypto.randomUUID()}`;
  let response: Response;
  try {
    response = await fetch(healthUrl, {
      method: "GET",
      headers: { "x-vynodea-connector-challenge": challenge },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000)
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new HttpError(400, `Connector target health check failed: could not reach ${healthUrl} (${detail}). Ensure the Vynodea runtime is running and the Cloudflare tunnel is active.`);
  }
  if (!response.ok) {
    throw new HttpError(400, `Connector target health check failed: ${healthUrl} returned HTTP ${response.status}.`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new HttpError(400, `Connector target health check failed: ${healthUrl} did not return JSON.`);
  }
  const health = runtimeHealthSchema.safeParse(body);
  if (!health.success || health.data.challenge !== challenge) {
    throw new HttpError(400, `Connector target handshake failed: ${healthUrl} is not a Vynodea runtime.`);
  }
  if (!health.data.proof || health.data.proof !== (await hmacBase64Url(connectorToken, challenge))) {
    throw new HttpError(400, "Connector target handshake failed: the runtime behind this tunnel does not hold this connector token. Restart it with `vynodea remote connect`.");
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

async function hmacBase64Url(key: string, message: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64Url(new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(message))));
}

// 24 characters from an alphabet without look-alikes (no I, L, O, U): 120 random bits.
const SETUP_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function newSetupCode(): string {
  const chars = Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) => SETUP_CODE_ALPHABET[byte & 31]);
  return chars.join("").match(/.{4}/g)!.join("-");
}

async function sha256Base64Url(value: string): Promise<string> {
  return base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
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
