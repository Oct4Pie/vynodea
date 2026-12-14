// SPDX-License-Identifier: Apache-2.0
import type {
  AdminAuditEntry,
  AdminRuntime,
  AdminUser,
  AuthenticatedSession,
  ControlPlaneSession,
  ControlPlaneUser,
  EmailToken,
  EmailTokenPurpose,
  GitHubAppConnection,
  GitHubAppConnectionMode,
  GitHubAppRepository,
  McpOAuthAuthorizationCode,
  McpOAuthClient,
  McpOAuthRefreshToken,
  OAuthState,
  PasswordCredential,
  RuntimeConnectorToken,
  RuntimeRegistration,
  SetupCode,
  ServiceSettings
} from "./types.js";

export interface OAuthUserInput {
  provider: "github" | "mock";
  providerUserId: string;
  email?: string;
  name: string;
  avatarUrl?: string;
}

export interface McpOAuthPruneResult {
  clients: number;
  codes: number;
  refreshTokens: number;
}

export interface AdminListInput {
  search?: string;
  limit: number;
  offset: number;
}

export interface UsageWindow {
  today: string;
  weekStart: string;
}

export interface AdminCounts {
  users: number;
  runtimes: number;
  connectedRuntimes: number;
  requestsToday: number;
  requestsWeek: number;
}

export interface RuntimeRepository {
  listRuntimesForUser(userId: string): Promise<RuntimeRegistration[]>;
  countActiveRuntimes(): Promise<number>;
  findRuntimeForUser(userId: string, runtimeIdOrSlug: string): Promise<RuntimeRegistration | undefined>;
  findRuntimeByResourceForUser(userId: string, resource: string): Promise<RuntimeRegistration | undefined>;
  findActiveRuntimeBySlug(slug: string): Promise<RuntimeRegistration | undefined>;
  findLatestRuntimeBySlug(slug: string): Promise<RuntimeRegistration | undefined>;
  findRuntimeByPublicHostname(hostname: string): Promise<RuntimeRegistration | undefined>;
  createRuntime(runtime: RuntimeRegistration): Promise<void>;
  updateRuntime(runtime: RuntimeRegistration): Promise<void>;
  refreshConnector(runtimeId: string, targetUrl: string, now: string): Promise<boolean>;
  createRuntimeConnectorToken(input: RuntimeConnectorToken): Promise<void>;
  findRuntimeConnectorToken(runtimeId: string, tokenHash: string): Promise<RuntimeConnectorToken | undefined>;
  // Also drops the runtime's unused setup codes, so none can mint a new token afterwards.
  revokeRuntimeConnectorTokens(runtimeId: string, now: string): Promise<void>;
  markRuntimeConnectorTokenUsed(tokenHash: string, now: string): Promise<void>;
  revokeMcpOAuthRefreshTokensForRuntime(runtimeId: string, now: string): Promise<void>;
  createSetupCode(input: SetupCode): Promise<void>;
  // Deletes the code and returns it, if it exists and has not expired. A code works once.
  consumeSetupCode(codeHash: string, now: string): Promise<SetupCode | undefined>;
  pruneSetupCodes(now: string): Promise<number>;
}

export interface AuthRepository {
  upsertOAuthUser(input: OAuthUserInput): Promise<ControlPlaneUser>;
  findUserById(userId: string): Promise<ControlPlaneUser | undefined>;
  findUserByProvider(provider: string, providerUserId: string): Promise<ControlPlaneUser | undefined>;
  recordTermsAcceptance(userId: string, version: string, now: string): Promise<void>;
  createSession(input: ControlPlaneSession): Promise<void>;
  // Skips sessions of suspended users.
  findSessionByTokenHash(tokenHash: string, now: string): Promise<AuthenticatedSession | undefined>;
  deleteSessionByTokenHash(tokenHash: string): Promise<void>;
  listSessionsForUser(userId: string, now: string): Promise<ControlPlaneSession[]>;
  deleteSessionById(sessionId: string): Promise<void>;
  createOAuthState(input: OAuthState): Promise<void>;
  consumeOAuthState(state: string, provider: string, now: string): Promise<OAuthState | undefined>;
  findPasswordCredentialByEmail(email: string): Promise<PasswordCredential | undefined>;
  createPasswordCredential(user: ControlPlaneUser, credential: PasswordCredential): Promise<void>;
  updatePasswordCredential(credential: PasswordCredential): Promise<void>;
  findPasswordCredentialByUserId(userId: string): Promise<PasswordCredential | undefined>;
  deleteSessionsForUser(userId: string): Promise<void>;
  createEmailToken(input: EmailToken): Promise<void>;
  findEmailToken(tokenHash: string): Promise<EmailToken | undefined>;
  findLatestEmailToken(userId: string, purpose: EmailTokenPurpose): Promise<EmailToken | undefined>;
  // Marks the token used only if it is unused and unexpired; returns undefined otherwise.
  consumeEmailToken(tokenHash: string, purpose: EmailTokenPurpose, now: string): Promise<EmailToken | undefined>;
  invalidateEmailTokens(userId: string, purpose: EmailTokenPurpose, now: string): Promise<void>;
  pruneEmailTokens(now: string): Promise<number>;
}

export interface McpOAuthRepository {
  createMcpOAuthClient(input: McpOAuthClient): Promise<void>;
  findMcpOAuthClient(clientId: string): Promise<McpOAuthClient | undefined>;
  listMcpOAuthClientsForUser(userId: string, now: string): Promise<McpOAuthClient[]>;
  revokeMcpOAuthRefreshTokensForClient(clientId: string, userId: string, now: string): Promise<void>;
  createMcpOAuthAuthorizationCode(input: McpOAuthAuthorizationCode): Promise<void>;
  consumeMcpOAuthAuthorizationCode(codeHash: string, now: string): Promise<McpOAuthAuthorizationCode | undefined>;
  createMcpOAuthRefreshToken(input: McpOAuthRefreshToken): Promise<void>;
  findMcpOAuthRefreshTokenByHash(tokenHash: string): Promise<McpOAuthRefreshToken | undefined>;
  // Returns false when the token was already revoked, so a racing reuse is detected.
  rotateMcpOAuthRefreshToken(tokenHash: string, now: string): Promise<boolean>;
  revokeMcpOAuthRefreshTokenFamily(familyId: string, now: string): Promise<void>;
  pruneMcpOAuthState(input: { now: string; unusedClientCreatedBefore: string }): Promise<McpOAuthPruneResult>;
}

export interface GitHubConnectionRepository {
  listGithubAppConnectionsForUser(userId: string): Promise<GitHubAppConnection[]>;
  findGithubAppConnectionForUser(userId: string, mode: GitHubAppConnectionMode, installationIdOrConnectionId: string): Promise<GitHubAppConnection | undefined>;
  upsertGithubAppConnection(input: GitHubAppConnection): Promise<void>;
  listGithubAppRepositoriesForUser(userId: string): Promise<GitHubAppRepository[]>;
  listGithubAppRepositoriesForConnection(connectionId: string): Promise<GitHubAppRepository[]>;
  replaceGithubAppRepositoriesForConnection(connectionId: string, repositories: GitHubAppRepository[]): Promise<void>;
}

export interface ServiceRepository {
  getServiceSettings(): Promise<ServiceSettings>;
  setServiceSettings(settings: ServiceSettings, now: string): Promise<void>;
  incrementRuntimeUsage(runtimeId: string, day: string): Promise<void>;
  pruneRuntimeUsage(beforeDay: string): Promise<number>;
}

export interface AdminRepository extends ServiceRepository {
  adminCounts(input: UsageWindow & { connectedSince: string }): Promise<AdminCounts>;
  listUsersForAdmin(input: AdminListInput): Promise<{ items: AdminUser[]; total: number }>;
  listRuntimesForAdmin(input: AdminListInput & UsageWindow): Promise<{ items: AdminRuntime[]; total: number }>;
  findRuntimeById(runtimeId: string): Promise<RuntimeRegistration | undefined>;
  updateUserSuspension(userId: string, suspension: { suspendedAt: string; reason: string } | undefined, now: string): Promise<void>;
  createAdminAuditEntry(entry: AdminAuditEntry): Promise<void>;
  listAdminAuditEntries(limit: number): Promise<AdminAuditEntry[]>;
}
