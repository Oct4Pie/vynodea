import crypto from "node:crypto";
import type { ControlPlaneConfig } from "./types.js";
import type { TunnelProvider, TunnelProvisionInput, TunnelProvisionResult } from "./types.js";

interface CloudflareResponse<T> {
  success: boolean;
  errors?: Array<{ message?: string }>;
  result: T;
}

interface CloudflareTunnelResult {
  id: string;
  name: string;
  token?: string;
}

interface CloudflareDnsResult {
  id: string;
}

export class CloudflareTunnelProvider implements TunnelProvider {
  constructor(private readonly config: ControlPlaneConfig) {}

  async provision(input: TunnelProvisionInput): Promise<TunnelProvisionResult> {
    const accountId = required(this.config.cloudflare.accountId, "Cloudflare account id");
    const zoneId = required(this.config.cloudflare.zoneId, "Cloudflare zone id");
    const tunnelName = `devruntime-${input.slug}`;
    const tunnel = await this.cloudflare<CloudflareTunnelResult>(`/accounts/${accountId}/cfd_tunnel`, {
      method: "POST",
      body: {
        name: tunnelName,
        config_src: "cloudflare"
      }
    });
    await this.cloudflare(`/accounts/${accountId}/cfd_tunnel/${tunnel.id}/configurations`, {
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
    const dns = await this.cloudflare<CloudflareDnsResult>(`/zones/${zoneId}/dns_records`, {
      method: "POST",
      body: {
        type: "CNAME",
        name: input.hostname,
        content: `${tunnel.id}.cfargotunnel.com`,
        proxied: true,
        comment: `DevRuntime managed tunnel for ${input.slug}`
      }
    });
    const token = tunnel.token ?? (await this.rotateToken({ tunnelId: tunnel.id, tunnelName }));
    return {
      tunnelId: tunnel.id,
      tunnelName,
      tunnelTarget: `${tunnel.id}.cfargotunnel.com`,
      tunnelToken: token,
      dnsRecordId: dns.id
    };
  }

  async rotateToken(input: { tunnelId: string; tunnelName: string }): Promise<string> {
    const accountId = required(this.config.cloudflare.accountId, "Cloudflare account id");
    const response = await this.cloudflare<string>(`/accounts/${accountId}/cfd_tunnel/${input.tunnelId}/token`, {
      method: "GET"
    });
    if (!response) throw new Error("Cloudflare did not return a tunnel token.");
    return response;
  }

  private async cloudflare<T>(path: string, input: { method: "GET" | "POST" | "PUT"; body?: Record<string, unknown> }): Promise<T> {
    const token = required(this.config.cloudflare.apiToken, "Cloudflare API token");
    const response = await fetch(`${this.config.cloudflare.apiBaseUrl}${path}`, {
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
      throw new Error(`Cloudflare API request failed: ${message}`);
    }
    return parsed?.result as T;
  }
}

export class MockTunnelProvider implements TunnelProvider {
  async provision(input: TunnelProvisionInput): Promise<TunnelProvisionResult> {
    const tunnelId = deterministicUuid(input.hostname);
    return {
      tunnelId,
      tunnelName: `devruntime-${input.slug}`,
      tunnelTarget: `${tunnelId}.cfargotunnel.com`,
      tunnelToken: `mock-token-${input.slug}-${tunnelId.slice(0, 8)}`,
      dnsRecordId: `dns_${crypto.createHash("sha1").update(input.hostname).digest("hex").slice(0, 16)}`
    };
  }

  async rotateToken(input: { tunnelId: string; tunnelName: string }): Promise<string> {
    return `mock-token-${input.tunnelName}-${input.tunnelId.slice(0, 8)}-${Date.now()}`;
  }
}

export function createTunnelProvider(config: ControlPlaneConfig): TunnelProvider {
  return config.cloudflare.mode === "live" ? new CloudflareTunnelProvider(config) : new MockTunnelProvider();
}

function deterministicUuid(input: string): string {
  const hash = crypto.createHash("sha256").update(input).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

function required(value: string | undefined, label: string): string {
  if (!value) throw new Error(`${label} is required.`);
  return value;
}
