export interface ControlPlaneRuntimeConfig {
  publicBaseUrl: string;
  rootDomain: string;
  runtimeLocalService: string;
  defaultUserId?: string;
  cloudflare: {
    mode: "live" | "mock";
    apiBaseUrl: string;
    apiToken?: string;
    accountId?: string;
    zoneId?: string;
  };
}

export type RuntimeStatus = "provisioned" | "error" | "revoked";

export interface RuntimeRegistration {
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
  status: RuntimeStatus;
  createdAt: string;
  updatedAt: string;
  lastTokenRotatedAt?: string;
  lastError?: string;
}

export interface ControlPlaneSummary {
  cloudflareMode: "live" | "mock";
  rootDomain: string;
  publicBaseUrl: string;
  runtimeLocalService: string;
  runtimes: RuntimeRegistration[];
}

export interface ConnectionBundle {
  runtimeId: string;
  publicUrl: string;
  mcpUrl: string;
  tunnelId: string;
  tunnelName: string;
  tunnelToken: string;
  cloudflaredCommand: string[];
  env: Record<string, string>;
}

export interface TunnelProvisionInput {
  slug: string;
  hostname: string;
  localService: string;
}

export interface TunnelProvisionResult {
  tunnelId: string;
  tunnelName: string;
  tunnelTarget: string;
  tunnelToken: string;
  dnsRecordId?: string;
}

export interface TunnelProvider {
  provision(input: TunnelProvisionInput): Promise<TunnelProvisionResult>;
  rotateToken(input: { tunnelId: string; tunnelName: string }): Promise<string>;
}
