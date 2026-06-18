// SPDX-License-Identifier: Apache-2.0
import type {
  GitHubAppConnectionRecord,
  GitHubAppRepositoryRecord,
  McpOAuthAuthorizationCodeRecord,
  McpOAuthClientRecord,
  McpOAuthRefreshTokenRecord,
  OAuthStateRecord,
  PasswordCredentialRecord,
  RuntimeConnectorTokenRecord,
  RuntimeRegistrationRecord,
  SessionRecord,
  UserRecord
} from "./schema.js";

export type ControlPlaneAuthMode = "disabled" | "github" | "password" | "password+github" | "mock";

export interface ControlPlaneAuthMethods {
  password: boolean;
  github: boolean;
  mock: boolean;
}

export interface ControlPlaneRuntimeConfig {
  publicBaseUrl: string;
  rootDomain: string;
  runtimeSubdomain?: string;
  runtimeLocalService: string;
  defaultUserId?: string;
  maxRuntimesPerUser: number;
  maxRemoteRuntimes: number;
  mcpOAuth: {
    issuer: string;
    privateJwk?: string;
    accessTokenTtlSeconds: number;
    refreshTokenTtlSeconds: number;
  };
  auth: {
    mode: ControlPlaneAuthMode;
    githubClientId?: string;
    githubClientSecret?: string;
    sessionCookieName: string;
    sessionCookieDomain?: string;
    sessionTtlSeconds: number;
  };
  cloudflare: {
    mode: "live" | "mock";
    apiBaseUrl: string;
    apiToken?: string;
    accountId?: string;
    zoneId?: string;
  };
  skipConnectorHandshake?: boolean;
  githubApp: {
    centralAppId?: string;
    centralAppSlug?: string;
    centralAppPrivateKey?: string;
    centralAppClientId?: string;
    centralAppClientSecret?: string;
    apiBaseUrl: string;
    webBaseUrl: string;
    customAppMode: "disabled" | "local-only";
  };
}

export type RuntimeStatus = RuntimeRegistrationRecord["status"];
export type RuntimeConnectorToken = RuntimeConnectorTokenRecord;

export type RuntimeRegistration = Omit<RuntimeRegistrationRecord, "targetUrl" | "targetUpdatedAt" | "lastError"> & {
  targetUrl?: string;
  targetUpdatedAt?: string;
  lastError?: string;
};
export type ControlPlaneUser = Omit<UserRecord, "email" | "avatarUrl"> & {
  email?: string;
  avatarUrl?: string;
};
export type ControlPlaneSession = SessionRecord;
export type OAuthState = OAuthStateRecord;
export type PasswordCredential = PasswordCredentialRecord;
export type McpOAuthClient = McpOAuthClientRecord;
export type McpOAuthAuthorizationCode = McpOAuthAuthorizationCodeRecord;
export type McpOAuthRefreshToken = McpOAuthRefreshTokenRecord;
export type GitHubAppConnectionMode = GitHubAppConnectionRecord["mode"];
export type GitHubAppConnectionStatus = GitHubAppConnectionRecord["status"];
export type GitHubAppConnection = Omit<GitHubAppConnectionRecord, "accountAvatarUrl" | "lastSyncedAt" | "lastError"> & {
  accountAvatarUrl?: string;
  lastSyncedAt?: string;
  lastError?: string;
};
export type GitHubAppRepository = Omit<GitHubAppRepositoryRecord, "private" | "selected"> & {
  private: boolean;
  selected: boolean;
};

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
  rootDomain: string;
  runtimeDomain: string;
  publicBaseUrl: string;
  runtimeLocalService: string;
  maxRuntimesPerUser: number;
  maxRemoteRuntimes: number;
  remoteCapacity: RemoteCapacity;
  routing: {
    defaultMode: "worker-dispatch";
    runtimeWildcard: string;
    runtimeRoute: string;
    connectorTarget: "quick-trycloudflare";
    byoCloudflareMode: "optional";
  };
  runtimes: RuntimeRegistration[];
}

export interface RemoteCapacity {
  available: boolean;
  active: number;
  max: number;
  reason: "available" | "reserved" | "global_limit";
  message: string;
  fallbackCommand: string;
}

export interface GitHubAppStatus {
  mode: "disabled" | "vynodea" | "vynodea+custom" | "custom";
  central: {
    configured: boolean;
    appSlug?: string;
    installUrl?: string;
    linkExistingUrl?: string;
    appUrl?: string;
    setupCallbackUrl: string;
    userVerificationConfigured: boolean;
  };
  custom: {
    enabled: boolean;
    mode: ControlPlaneRuntimeConfig["githubApp"]["customAppMode"];
    storage: "local-machine";
  };
  connections: GitHubAppConnection[];
  repositories: GitHubAppRepository[];
}

export interface GitHubAppRemoteAction {
  kind: "install" | "link_existing";
  label: string;
  href: string;
}

export interface ConnectorGitHubStatus {
  provider: "vynodea_remote";
  configured: boolean;
  state: "not_configured" | "not_linked" | "linked";
  installationCount: number;
  repositoryCount: number;
  canSyncRepositories: boolean;
  canCreatePullRequests: boolean;
  message: string;
  installUrl?: string;
  linkExistingUrl?: string;
  appUrl?: string;
  primaryAction?: GitHubAppRemoteAction;
  secondaryActions: GitHubAppRemoteAction[];
}

export interface AuthStatus {
  authenticated: boolean;
  authMode: ControlPlaneRuntimeConfig["auth"]["mode"];
  authMethods: ControlPlaneAuthMethods;
  user?: AuthenticatedUser;
}

export interface ConnectionBundle {
  runtimeId: string;
  slug: string;
  publicUrl: string;
  mcpUrl: string;
  connectorToken: string;
  connectorRegistrationEndpoint: string;
  vynodeaCommand: string[];
  env: Record<string, string>;
}

export interface ConnectorTargetUpdate {
  runtime: RuntimeRegistration;
  targetUrl: string;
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
