// SPDX-License-Identifier: Apache-2.0
import type { ConnectorGithubStatus, RemoteCapacityResponse } from "@vynodea/shared";
export type { AdminAuditEntry, AdminRuntime, AdminUser, ServiceSettings } from "@vynodea/shared";
import type {
  EmailTokenRecord,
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
  SetupCodeRecord,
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
  dailyToolLimit?: number;
  // Lowercased. Admin rights also need a verified email.
  adminEmails?: string[];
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
  // Test-only origins accepted as connector targets in place of *.trycloudflare.com.
  testConnectorTargetOrigins?: string[];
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
export type SetupCode = SetupCodeRecord;

export type RuntimeRegistration = Omit<RuntimeRegistrationRecord, "targetUrl" | "targetUpdatedAt" | "lastError"> & {
  targetUrl?: string;
  targetUpdatedAt?: string;
  lastError?: string;
};
export type ControlPlaneUser = Omit<UserRecord, "email" | "avatarUrl" | "termsAcceptedAt" | "termsVersion" | "suspendedAt" | "suspensionReason"> & {
  email?: string;
  avatarUrl?: string;
  termsAcceptedAt?: string;
  termsVersion?: string;
  suspendedAt?: string;
  suspensionReason?: string;
};
export type ControlPlaneSession = SessionRecord;
export type OAuthState = OAuthStateRecord;
export type PasswordCredential = PasswordCredentialRecord;
export type EmailToken = EmailTokenRecord;
export type EmailTokenPurpose = EmailTokenRecord["purpose"];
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

export type RemoteCapacity = RemoteCapacityResponse;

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

export type ConnectorGitHubStatus = ConnectorGithubStatus;
export type GitHubAppRemoteAction = NonNullable<ConnectorGithubStatus["primaryAction"]>;

export interface AuthStatus {
  authenticated: boolean;
  authMode: ControlPlaneRuntimeConfig["auth"]["mode"];
  authMethods: ControlPlaneAuthMethods;
  emailEnabled: boolean;
  user?: AuthenticatedUser & { emailVerified: boolean; termsAccepted: boolean; admin: boolean };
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
  targetChanged: boolean;
}
