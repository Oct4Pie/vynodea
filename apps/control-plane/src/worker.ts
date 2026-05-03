interface Env {
  DB: D1Database;
  ARTIFACTS?: R2Bucket;
  ASSETS?: Fetcher;
  ROOT_DOMAIN: string;
  RUNTIME_LOCAL_SERVICE: string;
  CONTROL_PLANE_MODE?: "live" | "mock";
  CLOUDFLARE_API_BASE_URL?: string;
  CLOUDFLARE_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_ZONE_ID?: string;
}

interface RuntimeRegistration {
  id: string;
  userId: string;
  slug: string;
  hostname: string;
  publicUrl: string;
  tunnelId: string;
  tunnelName: string;
  tunnelTarget: string;
  tunnelToken: string;
  dnsRecordId?: string;
  localService: string;
  status: "provisioned" | "error" | "revoked";
  createdAt: string;
  updatedAt: string;
  lastTokenRotatedAt?: string;
  lastError?: string;
}

interface RuntimeRow {
  id: string;
  user_id: string;
  slug: string;
  hostname: string;
  public_url: string;
  tunnel_id: string;
  tunnel_name: string;
  tunnel_target: string;
  tunnel_token: string;
  dns_record_id: string | null;
  local_service: string;
  status: RuntimeRegistration["status"];
  created_at: string;
  updated_at: string;
  last_token_rotated_at: string | null;
  last_error: string | null;
}

interface CloudflareResponse<T> {
  success: boolean;
  errors?: Array<{ message?: string }>;
  result: T;
}

interface TunnelProvisionResult {
  tunnelId: string;
  tunnelName: string;
  tunnelTarget: string;
  tunnelToken: string;
  dnsRecordId?: string;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (url.pathname === "/health") return json({ ok: true });
      if (url.pathname.startsWith("/api/")) return handleApi(request, env, ctx, url);
      return env.ASSETS?.fetch(request) ?? new Response("DevRuntime control plane assets are not configured.", { status: 404 });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      return json({ error: error instanceof Error ? error.message : String(error) }, { status });
    }
  }
} satisfies ExportedHandler<Env>;

async function handleApi(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  if (request.method === "GET" && url.pathname === "/api/summary") {
    const runtimes = await listRuntimes(env);
    return json({
      cloudflareMode: cloudflareMode(env),
      rootDomain: rootDomain(env),
      publicBaseUrl: url.origin,
      runtimeLocalService: runtimeLocalService(env),
      runtimes: runtimes.map(redactedRuntime)
    });
  }

  if (request.method === "GET" && url.pathname === "/api/runtimes") {
    return json((await listRuntimes(env)).map(redactedRuntime));
  }

  if (request.method === "POST" && url.pathname === "/api/runtimes") {
    const body = await readJson(request);
    const runtime = await createRuntime(env, ctx, {
      slug: requiredString(body.slug, "slug"),
      localService: optionalString(body.localService),
      userId: optionalString(body.userId)
    });
    return json(redactedRuntime(runtime), { status: 201 });
  }

  const runtimeMatch = url.pathname.match(/^\/api\/runtimes\/([^/]+)$/);
  if (request.method === "GET" && runtimeMatch) {
    return json(redactedRuntime(await getRuntime(env, decodeURIComponent(runtimeMatch[1]))));
  }

  const bundleMatch = url.pathname.match(/^\/api\/runtimes\/([^/]+)\/connection-bundle$/);
  if (request.method === "GET" && bundleMatch) {
    return json(await connectionBundle(env, decodeURIComponent(bundleMatch[1])));
  }

  const rotateMatch = url.pathname.match(/^\/api\/runtimes\/([^/]+)\/rotate-token$/);
  if (request.method === "POST" && rotateMatch) {
    const runtime = await rotateTunnelToken(env, ctx, decodeURIComponent(rotateMatch[1]));
    return json(redactedRuntime(runtime));
  }

  return json({ error: "not_found" }, { status: 404 });
}

async function listRuntimes(env: Env): Promise<RuntimeRegistration[]> {
  const { results } = await env.DB.prepare("select * from runtime_registrations order by created_at desc").all<RuntimeRow>();
  return results.map(runtimeFromRow);
}

async function getRuntime(env: Env, runtimeIdOrSlug: string): Promise<RuntimeRegistration> {
  const row = await env.DB.prepare("select * from runtime_registrations where id = ? or slug = ? limit 1").bind(runtimeIdOrSlug, runtimeIdOrSlug).first<RuntimeRow>();
  if (!row) throw new HttpError(404, "Runtime not found.");
  return runtimeFromRow(row);
}

async function createRuntime(
  env: Env,
  ctx: ExecutionContext,
  input: { slug: string; localService?: string; userId?: string }
): Promise<RuntimeRegistration> {
  const slug = normalizeSlug(input.slug);
  const existing = await env.DB.prepare("select id from runtime_registrations where slug = ? and status != 'revoked' limit 1").bind(slug).first<{ id: string }>();
  if (existing) throw new HttpError(409, `Slug is already reserved: ${slug}`);
  const now = new Date().toISOString();
  const hostname = `${slug}.${rootDomain(env)}`;
  const localService = normalizeLocalService(input.localService ?? runtimeLocalService(env));
  const provisioned = await provisionTunnel(env, { slug, hostname, localService });
  const runtime: RuntimeRegistration = {
    id: id("rt"),
    userId: input.userId ?? "cloud-user",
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
  await env.DB.prepare(
    `insert into runtime_registrations (
      id, user_id, slug, hostname, public_url, tunnel_id, tunnel_name, tunnel_target,
      tunnel_token, dns_record_id, local_service, status, created_at, updated_at
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      runtime.id,
      runtime.userId,
      runtime.slug,
      runtime.hostname,
      runtime.publicUrl,
      runtime.tunnelId,
      runtime.tunnelName,
      runtime.tunnelTarget,
      runtime.tunnelToken,
      runtime.dnsRecordId ?? null,
      runtime.localService,
      runtime.status,
      runtime.createdAt,
      runtime.updatedAt
    )
    .run();
  ctx.waitUntil(writeArtifact(env, `runtimes/${runtime.id}/provisioned.json`, redactedRuntime(runtime)));
  return runtime;
}

async function rotateTunnelToken(env: Env, ctx: ExecutionContext, runtimeIdOrSlug: string): Promise<RuntimeRegistration> {
  const runtime = await getRuntime(env, runtimeIdOrSlug);
  const token = await rotateToken(env, runtime);
  const now = new Date().toISOString();
  await env.DB.prepare("update runtime_registrations set tunnel_token = ?, last_token_rotated_at = ?, updated_at = ? where id = ?")
    .bind(token, now, now, runtime.id)
    .run();
  const next = { ...runtime, tunnelToken: token, lastTokenRotatedAt: now, updatedAt: now };
  ctx.waitUntil(writeArtifact(env, `runtimes/${runtime.id}/rotated-${Date.now()}.json`, redactedRuntime(next)));
  return next;
}

async function connectionBundle(env: Env, runtimeIdOrSlug: string): Promise<{
  runtimeId: string;
  publicUrl: string;
  mcpUrl: string;
  tunnelId: string;
  tunnelName: string;
  tunnelToken: string;
  cloudflaredCommand: string[];
  env: Record<string, string>;
}> {
  const runtime = await getRuntime(env, runtimeIdOrSlug);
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

async function provisionTunnel(env: Env, input: { slug: string; hostname: string; localService: string }): Promise<TunnelProvisionResult> {
  if (cloudflareMode(env) === "mock") {
    const tunnelId = deterministicUuid(input.hostname);
    return {
      tunnelId,
      tunnelName: `devruntime-${input.slug}`,
      tunnelTarget: `${tunnelId}.cfargotunnel.com`,
      tunnelToken: `mock-token-${input.slug}-${tunnelId.slice(0, 8)}`,
      dnsRecordId: `dns_${hash(input.hostname).slice(0, 16)}`
    };
  }
  const accountId = requiredEnv(env.CLOUDFLARE_ACCOUNT_ID, "CLOUDFLARE_ACCOUNT_ID");
  const zoneId = requiredEnv(env.CLOUDFLARE_ZONE_ID, "CLOUDFLARE_ZONE_ID");
  const tunnelName = `devruntime-${input.slug}`;
  const tunnel = await cloudflare<{ id: string; name: string; token?: string }>(env, `/accounts/${accountId}/cfd_tunnel`, {
    method: "POST",
    body: {
      name: tunnelName,
      config_src: "cloudflare"
    }
  });
  await cloudflare(env, `/accounts/${accountId}/cfd_tunnel/${tunnel.id}/configurations`, {
    method: "PUT",
    body: {
      config: {
        ingress: [
          {
            hostname: input.hostname,
            service: input.localService
          },
          {
            service: "http_status:404"
          }
        ]
      }
    }
  });
  const dns = await cloudflare<{ id: string }>(env, `/zones/${zoneId}/dns_records`, {
    method: "POST",
    body: {
      type: "CNAME",
      name: input.hostname,
      content: `${tunnel.id}.cfargotunnel.com`,
      proxied: true,
      comment: `DevRuntime managed tunnel for ${input.slug}`
    }
  });
  return {
    tunnelId: tunnel.id,
    tunnelName,
    tunnelTarget: `${tunnel.id}.cfargotunnel.com`,
    tunnelToken: tunnel.token ?? (await rotateToken(env, { tunnelId: tunnel.id, tunnelName } as RuntimeRegistration)),
    dnsRecordId: dns.id
  };
}

async function rotateToken(env: Env, runtime: Pick<RuntimeRegistration, "tunnelId">): Promise<string> {
  if (cloudflareMode(env) === "mock") return `mock-token-${runtime.tunnelId.slice(0, 8)}-${Date.now()}`;
  const accountId = requiredEnv(env.CLOUDFLARE_ACCOUNT_ID, "CLOUDFLARE_ACCOUNT_ID");
  const token = await cloudflare<string>(env, `/accounts/${accountId}/cfd_tunnel/${runtime.tunnelId}/token`, { method: "GET" });
  if (!token) throw new HttpError(502, "Cloudflare did not return a tunnel token.");
  return token;
}

async function cloudflare<T>(env: Env, path: string, input: { method: "GET" | "POST" | "PUT"; body?: Record<string, unknown> }): Promise<T> {
  const token = requiredEnv(env.CLOUDFLARE_API_TOKEN, "CLOUDFLARE_API_TOKEN");
  const response = await fetch(`${env.CLOUDFLARE_API_BASE_URL ?? "https://api.cloudflare.com/client/v4"}${path}`, {
    method: input.method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json"
    },
    body: input.body ? JSON.stringify(input.body) : undefined
  });
  const text = await response.text();
  const parsed = text ? (JSON.parse(text) as CloudflareResponse<T>) : undefined;
  if (!response.ok || parsed?.success === false) {
    const message = parsed?.errors?.map((error) => error.message).filter(Boolean).join("; ") || text || `HTTP ${response.status}`;
    throw new HttpError(502, `Cloudflare API request failed: ${message}`);
  }
  return parsed?.result as T;
}

async function writeArtifact(env: Env, key: string, body: unknown): Promise<void> {
  if (!env.ARTIFACTS) return;
  await env.ARTIFACTS.put(key, JSON.stringify(body, null, 2), {
    httpMetadata: {
      contentType: "application/json"
    }
  });
}

function runtimeFromRow(row: RuntimeRow): RuntimeRegistration {
  return {
    id: row.id,
    userId: row.user_id,
    slug: row.slug,
    hostname: row.hostname,
    publicUrl: row.public_url,
    tunnelId: row.tunnel_id,
    tunnelName: row.tunnel_name,
    tunnelTarget: row.tunnel_target,
    tunnelToken: row.tunnel_token,
    dnsRecordId: row.dns_record_id ?? undefined,
    localService: row.local_service,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastTokenRotatedAt: row.last_token_rotated_at ?? undefined,
    lastError: row.last_error ?? undefined
  };
}

function redactedRuntime(runtime: RuntimeRegistration): RuntimeRegistration {
  return {
    ...runtime,
    tunnelToken: runtime.tunnelToken ? "<redacted>" : ""
  };
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  if (!request.body) return {};
  return (await request.json()) as Record<string, unknown>;
}

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: {
      "content-type": "application/json",
      ...init.headers
    }
  });
}

function normalizeSlug(input: string): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/.test(slug)) {
    throw new HttpError(400, "Slug must be 3-63 lowercase letters, numbers, or dashes, and cannot start or end with a dash.");
  }
  return slug;
}

function normalizeLocalService(input: string): string {
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol)) throw new HttpError(400, "Local service must be an http or https URL.");
  if (!["127.0.0.1", "localhost", "::1"].includes(url.hostname)) throw new HttpError(400, "Local service must point at loopback.");
  return url.href.replace(/\/$/, "");
}

function requiredString(input: unknown, name: string): string {
  if (typeof input !== "string" || !input.trim()) throw new HttpError(400, `${name} is required.`);
  return input;
}

function optionalString(input: unknown): string | undefined {
  return typeof input === "string" && input.trim() ? input : undefined;
}

function rootDomain(env: Env): string {
  return (env.ROOT_DOMAIN || "devruntime.dev").replace(/^\*\./, "").replace(/\.$/, "");
}

function runtimeLocalService(env: Env): string {
  return env.RUNTIME_LOCAL_SERVICE || "http://127.0.0.1:3939";
}

function cloudflareMode(env: Env): "live" | "mock" {
  if (env.CONTROL_PLANE_MODE === "mock") return "mock";
  return env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_ZONE_ID ? "live" : "mock";
}

function requiredEnv(value: string | undefined, name: string): string {
  if (!value) throw new HttpError(500, `${name} is required.`);
  return value;
}

function id(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

function deterministicUuid(input: string): string {
  const value = hash(input);
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20, 32)}`;
}

function hash(input: string): string {
  const bytes = new TextEncoder().encode(input);
  return simpleHash(bytes);
}

function simpleHash(bytes: Uint8Array): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (const byte of bytes) {
    h1 = Math.imul(h1 ^ byte, 2654435761);
    h2 = Math.imul(h2 ^ byte, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, "0")}${(h1 >>> 0).toString(16).padStart(8, "0")}`.repeat(4).slice(0, 64);
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}
