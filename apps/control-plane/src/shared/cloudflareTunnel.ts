// SPDX-License-Identifier: Apache-2.0
import { z } from "zod/v4";
import { HttpError } from "./controlPlane.js";
import type { ControlPlaneRuntimeConfig, TunnelProvider, TunnelProvisionInput, TunnelProvisionResult } from "./types.js";

interface CloudflareTunnelResult {
  id: string;
  name: string;
  token?: string;
}

interface CloudflareDnsResult {
  id: string;
}

interface CloudflareTunnelCreateBody {
  name: string;
  config_src: "cloudflare";
}

interface CloudflareTunnelConfigurationBody {
  config: {
    ingress: Array<{ hostname?: string; service: string }>;
  };
}

interface CloudflareDnsCreateBody {
  type: "CNAME";
  name: string;
  content: string;
  proxied: boolean;
  comment: string;
}

type CloudflareRequestBody = CloudflareTunnelCreateBody | CloudflareTunnelConfigurationBody | CloudflareDnsCreateBody;

const cloudflareTunnelResultSchema: z.ZodType<CloudflareTunnelResult> = z.object({
  id: z.string(),
  name: z.string(),
  token: z.string().optional()
});

const cloudflareDnsResultSchema: z.ZodType<CloudflareDnsResult> = z.object({
  id: z.string()
});

const ignoredCloudflareResultSchema = z.union([z.object({}), z.null()]).optional().transform(() => undefined);

function cloudflareResponseSchema<T>(resultSchema: z.ZodType<T>) {
  return z.object({
    success: z.boolean(),
    errors: z.array(z.object({ message: z.string().optional() })).optional(),
    result: resultSchema.optional()
  });
}

export class CloudflareTunnelProvider implements TunnelProvider {
  constructor(private readonly config: ControlPlaneRuntimeConfig) {}

  async provision(input: TunnelProvisionInput): Promise<TunnelProvisionResult> {
    const accountId = required(this.config.cloudflare.accountId, "CLOUDFLARE_ACCOUNT_ID");
    const zoneId = required(this.config.cloudflare.zoneId, "CLOUDFLARE_ZONE_ID");
    const tunnelName = `vynodea-${input.slug}`;
    const tunnel = await this.cloudflare<CloudflareTunnelResult>(`/accounts/${accountId}/cfd_tunnel`, {
      method: "POST",
      resultSchema: cloudflareTunnelResultSchema,
      body: {
        name: tunnelName,
        config_src: "cloudflare"
      }
    });
    await this.cloudflare(`/accounts/${accountId}/cfd_tunnel/${tunnel.id}/configurations`, {
      method: "PUT",
      resultSchema: ignoredCloudflareResultSchema,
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
    const dns = await this.cloudflare<CloudflareDnsResult>(`/zones/${zoneId}/dns_records`, {
      method: "POST",
      resultSchema: cloudflareDnsResultSchema,
      body: {
        type: "CNAME",
        name: input.hostname,
        content: `${tunnel.id}.cfargotunnel.com`,
        proxied: true,
        comment: `Vynodea BYO tunnel route for ${input.slug}`
      }
    });
    return {
      tunnelId: tunnel.id,
      tunnelName,
      tunnelTarget: `${tunnel.id}.cfargotunnel.com`,
      tunnelToken: tunnel.token ?? (await this.rotateToken({ tunnelId: tunnel.id, tunnelName })),
      dnsRecordId: dns.id
    };
  }

  async rotateToken(input: { tunnelId: string; tunnelName: string }): Promise<string> {
    const accountId = required(this.config.cloudflare.accountId, "CLOUDFLARE_ACCOUNT_ID");
    const token = await this.cloudflare<string>(`/accounts/${accountId}/cfd_tunnel/${input.tunnelId}/token`, {
      method: "GET",
      resultSchema: z.string()
    });
    if (!token) throw new HttpError(502, "Cloudflare did not return a tunnel token.");
    return token;
  }

  private async cloudflare<T>(path: string, input: { method: "GET" | "POST" | "PUT"; resultSchema: z.ZodType<T>; body?: CloudflareRequestBody }): Promise<T> {
    const token = required(this.config.cloudflare.apiToken, "CLOUDFLARE_API_TOKEN");
    const response = await fetch(`${this.config.cloudflare.apiBaseUrl}${path}`, {
      method: input.method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json"
      },
      body: input.body ? JSON.stringify(input.body) : undefined
    });
    const text = await response.text();
    const parsed = text ? cloudflareResponseSchema(input.resultSchema).safeParse(JSON.parse(text)) : undefined;
    const body = parsed?.success ? parsed.data : undefined;
    if (!response.ok || parsed?.success === false) {
      const message = body?.errors?.map((error) => error.message).filter(Boolean).join("; ") || text || `HTTP ${response.status}`;
      throw new HttpError(502, `Cloudflare API request failed: ${message}`);
    }
    if (!body) throw new HttpError(502, "Cloudflare API response did not match the expected shape.");
    return input.resultSchema.parse(body.result);
  }
}

export class MockTunnelProvider implements TunnelProvider {
  async provision(input: TunnelProvisionInput): Promise<TunnelProvisionResult> {
    const tunnelId = deterministicUuid(input.hostname);
    return {
      tunnelId,
      tunnelName: `vynodea-${input.slug}`,
      tunnelTarget: `${tunnelId}.cfargotunnel.com`,
      tunnelToken: `mock-token-${input.slug}-${tunnelId.slice(0, 8)}`,
      dnsRecordId: `dns_${hash(input.hostname).slice(0, 16)}`
    };
  }

  async rotateToken(input: { tunnelId: string; tunnelName: string }): Promise<string> {
    return `mock-token-${input.tunnelName}-${input.tunnelId.slice(0, 8)}-${Date.now()}`;
  }
}

export function createTunnelProvider(config: ControlPlaneRuntimeConfig): TunnelProvider {
  return config.cloudflare.mode === "live" ? new CloudflareTunnelProvider(config) : new MockTunnelProvider();
}

function required(value: string | undefined, name: string): string {
  if (!value) throw new HttpError(500, `${name} is required.`);
  return value;
}

function deterministicUuid(input: string): string {
  const value = hash(input);
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20, 32)}`;
}

function hash(input: string): string {
  return simpleHash(new TextEncoder().encode(input));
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
