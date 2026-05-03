export interface ControlPlaneConfig {
  host: string;
  port: number;
  publicBaseUrl: string;
  dataDir: string;
  statePath: string;
  rootDomain: string;
  runtimeLocalService: string;
  cloudflare: {
    mode: "live" | "mock";
    apiBaseUrl: string;
    apiToken?: string;
    accountId?: string;
    zoneId?: string;
  };
}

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
  status: "provisioned" | "error" | "revoked";
  createdAt: string;
  updatedAt: string;
  lastTokenRotatedAt?: string;
  lastError?: string;
}

export interface ControlPlaneState {
  runtimes: RuntimeRegistration[];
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
