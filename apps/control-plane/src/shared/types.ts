import type { McpOAuthAuthorizationCodeRecord, McpOAuthClientRecord, McpOAuthRefreshTokenRecord, OAuthStateRecord, RuntimeRegistrationRecord, SessionRecord, UserRecord } from "./schema.js";

export interface ControlPlaneRuntimeConfig {
  publicBaseUrl: string;
  rootDomain: string;
  runtimeLocalService: string;
  defaultUserId?: string;
  managedTunnelLimit: number;
  mcpOAuth: {
    issuer: string;
    privateJwk?: string;
    accessTokenTtlSeconds: number;
    refreshTokenTtlSeconds: number;
  };
  auth: {
    mode: "disabled" | "github" | "mock";
    githubClientId?: string;
    githubClientSecret?: string;
    sessionCookieName: string;
    sessionTtlSeconds: number;
  };
  cloudflare: {
    mode: "live" | "mock";
    apiBaseUrl: string;
    apiToken?: string;
    accountId?: string;
    zoneId?: string;
  };
}

export type RuntimeStatus = RuntimeRegistrationRecord["status"];

export type RuntimeRegistration = Omit<RuntimeRegistrationRecord, "dnsRecordId" | "lastTokenRotatedAt" | "lastError"> & {
  dnsRecordId?: string;
  lastTokenRotatedAt?: string;
  lastError?: string;
};
export type ControlPlaneUser = Omit<UserRecord, "email" | "avatarUrl"> & {
  email?: string;
  avatarUrl?: string;
};
export type ControlPlaneSession = SessionRecord;
export type OAuthState = OAuthStateRecord;
export type McpOAuthClient = McpOAuthClientRecord;
export type McpOAuthAuthorizationCode = McpOAuthAuthorizationCodeRecord;
export type McpOAuthRefreshToken = McpOAuthRefreshTokenRecord;

export interface AuthenticatedUser {
  id: string;
  email?: string;
  name: string;
  avatarUrl?: string;
}

export interface AuthenticatedSession {
  user: AuthenticatedUser;
  session: ControlPlaneSession;
}

export interface ControlPlaneSummary {
  cloudflareMode: "live" | "mock";
  rootDomain: string;
  publicBaseUrl: string;
  runtimeLocalService: string;
  managedTunnelCapacity: {
    defaultMode: "managed";
    limit: number;
    used: number;
    available: number;
    fallback: "user-owned-cloudflare";
  };
  runtimes: RuntimeRegistration[];
}

export interface AuthStatus {
  authenticated: boolean;
  authMode: ControlPlaneRuntimeConfig["auth"]["mode"];
  user?: AuthenticatedUser;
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
