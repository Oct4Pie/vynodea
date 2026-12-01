// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod/v4";
import { publicUser } from "../shared/auth.js";
import type { AuthRepository, GitHubConnectionRepository, McpOAuthPruneResult, McpOAuthRepository, OAuthUserInput, RuntimeRepository } from "../shared/repository.js";
import type {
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
  RuntimeRegistration
} from "../shared/types.js";
import type { ControlPlaneState } from "./types.js";

const runtimeStatusSchema = z.enum(["reserved", "connected", "error", "revoked"]);
const githubConnectionModeSchema = z.enum(["vynodea", "custom"]);
const githubConnectionStatusSchema = z.enum(["active", "suspended", "deleted", "error"]);

const runtimeRegistrationSchema: z.ZodType<RuntimeRegistration> = z.object({
  id: z.string(),
  userId: z.string(),
  slug: z.string(),
  hostname: z.string(),
  publicUrl: z.string(),
  connectorTokenHash: z.string(),
  targetUrl: z.string().optional(),
  targetUpdatedAt: z.string().optional(),
  localService: z.string(),
  status: runtimeStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  lastError: z.string().optional()
});

const runtimeConnectorTokenSchema: z.ZodType<RuntimeConnectorToken> = z.object({
  tokenHash: z.string(),
  runtimeId: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  revokedAt: z.string().nullable()
});

const controlPlaneUserSchema: z.ZodType<ControlPlaneUser> = z.object({
  id: z.string(),
  provider: z.string(),
  providerUserId: z.string(),
  email: z.string().optional(),
  name: z.string(),
  avatarUrl: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string()
});

const controlPlaneSessionSchema: z.ZodType<ControlPlaneSession> = z.object({
  id: z.string(),
  userId: z.string(),
  tokenHash: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  lastSeenAt: z.string()
});

const passwordCredentialSchema: z.ZodType<PasswordCredential> = z.object({
  userId: z.string(),
  email: z.string(),
  passwordHash: z.string(),
  failedAttempts: z.string(),
  lockedUntil: z.string().nullable(),
  passwordChangedAt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  emailVerifiedAt: z.string().nullable().optional()
}).transform((credential) => ({ ...credential, emailVerifiedAt: credential.emailVerifiedAt === undefined ? credential.createdAt : credential.emailVerifiedAt }));

const emailTokenSchema: z.ZodType<EmailToken> = z.object({
  tokenHash: z.string(),
  userId: z.string(),
  purpose: z.enum(["password_reset", "email_verification"]),
  email: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  usedAt: z.string().nullable()
});

const oauthStateSchema: z.ZodType<OAuthState> = z.object({
  state: z.string(),
  provider: z.string(),
  returnTo: z.string(),
  createdAt: z.string(),
  expiresAt: z.string()
});

const mcpOAuthClientSchema: z.ZodType<McpOAuthClient> = z.object({
  id: z.string(),
  clientId: z.string(),
  clientName: z.string(),
  redirectUrisJson: z.string(),
  createdAt: z.string()
});

const mcpOAuthAuthorizationCodeSchema: z.ZodType<McpOAuthAuthorizationCode> = z.object({
  codeHash: z.string(),
  clientId: z.string(),
  userId: z.string(),
  runtimeId: z.string(),
  resource: z.string(),
  redirectUri: z.string(),
  scope: z.string(),
  codeChallenge: z.string(),
  codeChallengeMethod: z.string(),
  createdAt: z.string(),
  expiresAt: z.string()
});

const mcpOAuthRefreshTokenSchema: z.ZodType<McpOAuthRefreshToken> = z.object({
  tokenHash: z.string(),
  clientId: z.string(),
  userId: z.string(),
  runtimeId: z.string(),
  resource: z.string(),
  scope: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  revokedAt: z.string().nullable(),
  familyId: z.string().optional()
}).transform((token) => ({ ...token, familyId: token.familyId ?? token.tokenHash }));

const githubAppConnectionSchema: z.ZodType<GitHubAppConnection> = z.object({
  id: z.string(),
  userId: z.string(),
  mode: githubConnectionModeSchema,
  appId: z.string(),
  appSlug: z.string(),
  installationId: z.string(),
  accountLogin: z.string(),
  accountType: z.string(),
  accountAvatarUrl: z.string().optional(),
  repositorySelection: z.string(),
  permissionsJson: z.string(),
  status: githubConnectionStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  lastSyncedAt: z.string().optional(),
  lastError: z.string().optional()
});

const githubAppRepositorySchema: z.ZodType<GitHubAppRepository> = z.object({
  id: z.string(),
  userId: z.string(),
  connectionId: z.string(),
  installationId: z.string(),
  owner: z.string(),
  repo: z.string(),
  fullName: z.string(),
  cloneUrl: z.string(),
  htmlUrl: z.string(),
  defaultBranch: z.string(),
  private: z.boolean(),
  permissionsJson: z.string(),
  selected: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string()
});

const controlPlaneStateSchema: z.ZodType<ControlPlaneState> = z.object({
  runtimes: z.array(runtimeRegistrationSchema).default([]),
  runtimeConnectorTokens: z.array(runtimeConnectorTokenSchema).default([]),
  users: z.array(controlPlaneUserSchema).default([]),
  sessions: z.array(controlPlaneSessionSchema).default([]),
  oauthStates: z.array(oauthStateSchema).default([]),
  passwordCredentials: z.array(passwordCredentialSchema).default([]),
  emailTokens: z.array(emailTokenSchema).default([]),
  mcpOAuthClients: z.array(mcpOAuthClientSchema).default([]),
  mcpOAuthAuthorizationCodes: z.array(mcpOAuthAuthorizationCodeSchema).default([]),
  mcpOAuthRefreshTokens: z.array(mcpOAuthRefreshTokenSchema).default([]),
  githubAppConnections: z.array(githubAppConnectionSchema).default([]),
  githubAppRepositories: z.array(githubAppRepositorySchema).default([])
});

function freshEmptyState(): ControlPlaneState {
  return {
    runtimes: [],
    runtimeConnectorTokens: [],
    users: [],
    sessions: [],
    oauthStates: [],
    passwordCredentials: [],
    emailTokens: [],
    mcpOAuthClients: [],
    mcpOAuthAuthorizationCodes: [],
    mcpOAuthRefreshTokens: [],
    githubAppConnections: [],
    githubAppRepositories: []
  };
}

export class ControlPlaneStateStore {
  constructor(private readonly statePath: string) {}

  async read(): Promise<ControlPlaneState> {
    try {
      const raw = await fs.readFile(this.statePath, "utf8");
      return controlPlaneStateSchema.parse(JSON.parse(raw));
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) return freshEmptyState();
      throw error;
    }
  }

  async write(state: ControlPlaneState): Promise<void> {
    await fs.mkdir(path.dirname(this.statePath), { recursive: true });
    const tempPath = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tempPath, JSON.stringify(state, null, 2), { mode: 0o600 });
    await fs.rename(tempPath, this.statePath);
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export class JsonRuntimeRepository implements RuntimeRepository, AuthRepository, McpOAuthRepository, GitHubConnectionRepository {
  private readonly store: ControlPlaneStateStore;

  constructor(statePath: string) {
    this.store = new ControlPlaneStateStore(statePath);
  }

  async listRuntimesForUser(userId: string): Promise<RuntimeRegistration[]> {
    return (await this.store.read()).runtimes.filter((runtime) => runtime.userId === userId);
  }

  async countActiveRuntimes(): Promise<number> {
    return (await this.store.read()).runtimes.filter((runtime) => runtime.status !== "revoked").length;
  }

  async findRuntimeForUser(userId: string, runtimeIdOrSlug: string): Promise<RuntimeRegistration | undefined> {
    return (await this.store.read()).runtimes.find((runtime) => runtime.userId === userId && (runtime.id === runtimeIdOrSlug || runtime.slug === runtimeIdOrSlug));
  }

  async findRuntimeByResourceForUser(userId: string, resource: string): Promise<RuntimeRegistration | undefined> {
    return (await this.store.read()).runtimes.find((runtime) => runtime.userId === userId && runtime.status !== "revoked" && `${runtime.publicUrl}/mcp` === resource);
  }

  async findActiveRuntimeBySlug(slug: string): Promise<RuntimeRegistration | undefined> {
    return (await this.store.read()).runtimes.find((runtime) => runtime.slug === slug && runtime.status !== "revoked");
  }

  async findLatestRuntimeBySlug(slug: string): Promise<RuntimeRegistration | undefined> {
    const matches = (await this.store.read()).runtimes.filter((runtime) => runtime.slug === slug);
    return matches.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  }

  async findRuntimeByPublicHostname(hostname: string): Promise<RuntimeRegistration | undefined> {
    const normalized = hostname.toLowerCase();
    return (await this.store.read()).runtimes.find((runtime) => runtime.hostname.toLowerCase() === normalized && runtime.status !== "revoked");
  }

  async createRuntime(runtime: RuntimeRegistration): Promise<void> {
    const state = await this.store.read();
    state.runtimes.push(runtime);
    await this.store.write(state);
  }

  async updateRuntime(runtime: RuntimeRegistration): Promise<void> {
    const state = await this.store.read();
    const index = state.runtimes.findIndex((item) => item.id === runtime.id);
    if (index === -1) state.runtimes.push(runtime);
    else state.runtimes[index] = runtime;
    await this.store.write(state);
  }

  async createRuntimeConnectorToken(input: RuntimeConnectorToken): Promise<void> {
    const state = await this.store.read();
    state.runtimeConnectorTokens.push(input);
    await this.store.write(state);
  }

  async findRuntimeConnectorToken(runtimeId: string, tokenHash: string): Promise<RuntimeConnectorToken | undefined> {
    return (await this.store.read()).runtimeConnectorTokens.find((token) => token.runtimeId === runtimeId && token.tokenHash === tokenHash && !token.revokedAt);
  }

  async revokeRuntimeConnectorTokens(runtimeId: string, now: string): Promise<void> {
    const state = await this.store.read();
    for (const token of state.runtimeConnectorTokens) {
      if (token.runtimeId === runtimeId && !token.revokedAt) token.revokedAt = now;
    }
    await this.store.write(state);
  }

  async markRuntimeConnectorTokenUsed(tokenHash: string, now: string): Promise<void> {
    const state = await this.store.read();
    const token = state.runtimeConnectorTokens.find((item) => item.tokenHash === tokenHash);
    if (token) token.lastUsedAt = now;
    await this.store.write(state);
  }

  async revokeMcpOAuthRefreshTokensForRuntime(runtimeId: string, now: string): Promise<void> {
    const state = await this.store.read();
    for (const token of state.mcpOAuthRefreshTokens) {
      if (token.runtimeId === runtimeId && !token.revokedAt) token.revokedAt = now;
    }
    await this.store.write(state);
  }

  async upsertOAuthUser(input: OAuthUserInput): Promise<ControlPlaneUser> {
    const state = await this.store.read();
    const now = new Date().toISOString();
    const existing = state.users.find((user) => user.provider === input.provider && user.providerUserId === input.providerUserId);
    if (existing) {
      Object.assign(existing, {
        email: input.email,
        name: input.name,
        avatarUrl: input.avatarUrl,
        updatedAt: now
      });
      await this.store.write(state);
      return existing;
    }
    const user: ControlPlaneUser = {
      id: `user_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
      provider: input.provider,
      providerUserId: input.providerUserId,
      email: input.email,
      name: input.name,
      avatarUrl: input.avatarUrl,
      createdAt: now,
      updatedAt: now
    };
    state.users.push(user);
    await this.store.write(state);
    return user;
  }

  async findUserById(userId: string): Promise<ControlPlaneUser | undefined> {
    return (await this.store.read()).users.find((user) => user.id === userId);
  }

  async createSession(input: ControlPlaneSession): Promise<void> {
    const state = await this.store.read();
    state.sessions.push(input);
    await this.store.write(state);
  }

  async findSessionByTokenHash(tokenHash: string, now: string): Promise<AuthenticatedSession | undefined> {
    const state = await this.store.read();
    const session = state.sessions.find((item) => item.tokenHash === tokenHash && item.expiresAt > now);
    if (!session) return undefined;
    const user = state.users.find((item) => item.id === session.userId);
    if (!user) return undefined;
    session.lastSeenAt = now;
    await this.store.write(state);
    return {
      session,
      user: publicUser(user)
    };
  }

  async deleteSessionByTokenHash(tokenHash: string): Promise<void> {
    const state = await this.store.read();
    state.sessions = state.sessions.filter((session) => session.tokenHash !== tokenHash);
    await this.store.write(state);
  }

  async listSessionsForUser(userId: string, now: string): Promise<ControlPlaneSession[]> {
    return (await this.store.read()).sessions.filter(s => s.userId === userId && s.expiresAt > now).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async deleteSessionById(sessionId: string): Promise<void> {
    const state = await this.store.read();
    state.sessions = state.sessions.filter(s => s.id !== sessionId);
    await this.store.write(state);
  }

  async createOAuthState(input: OAuthState): Promise<void> {
    const state = await this.store.read();
    state.oauthStates.push(input);
    await this.store.write(state);
  }

  async consumeOAuthState(stateId: string, provider: string, now: string): Promise<OAuthState | undefined> {
    const state = await this.store.read();
    const index = state.oauthStates.findIndex((item) => item.state === stateId && item.provider === provider && item.expiresAt > now);
    if (index === -1) return undefined;
    const [oauthState] = state.oauthStates.splice(index, 1);
    await this.store.write(state);
    return oauthState;
  }

  async findPasswordCredentialByEmail(email: string): Promise<PasswordCredential | undefined> {
    return (await this.store.read()).passwordCredentials.find((credential) => credential.email === email);
  }

  async createPasswordCredential(user: ControlPlaneUser, credential: PasswordCredential): Promise<void> {
    const state = await this.store.read();
    state.users.push(user);
    state.passwordCredentials.push(credential);
    await this.store.write(state);
  }

  async updatePasswordCredential(credential: PasswordCredential): Promise<void> {
    const state = await this.store.read();
    const index = state.passwordCredentials.findIndex((item) => item.userId === credential.userId);
    if (index === -1) state.passwordCredentials.push(credential);
    else state.passwordCredentials[index] = credential;
    await this.store.write(state);
  }

  async findPasswordCredentialByUserId(userId: string): Promise<PasswordCredential | undefined> {
    return (await this.store.read()).passwordCredentials.find((credential) => credential.userId === userId);
  }

  async deleteSessionsForUser(userId: string): Promise<void> {
    const state = await this.store.read();
    state.sessions = state.sessions.filter((session) => session.userId !== userId);
    await this.store.write(state);
  }

  async createEmailToken(input: EmailToken): Promise<void> {
    const state = await this.store.read();
    state.emailTokens.push(input);
    await this.store.write(state);
  }

  async findEmailToken(tokenHash: string): Promise<EmailToken | undefined> {
    return (await this.store.read()).emailTokens.find((token) => token.tokenHash === tokenHash);
  }

  async findLatestEmailToken(userId: string, purpose: EmailTokenPurpose): Promise<EmailToken | undefined> {
    return (await this.store.read()).emailTokens
      .filter((token) => token.userId === userId && token.purpose === purpose)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  }

  async consumeEmailToken(tokenHash: string, purpose: EmailTokenPurpose, now: string): Promise<EmailToken | undefined> {
    const state = await this.store.read();
    const token = state.emailTokens.find((item) => item.tokenHash === tokenHash && item.purpose === purpose && !item.usedAt && item.expiresAt > now);
    if (!token) return undefined;
    token.usedAt = now;
    await this.store.write(state);
    return token;
  }

  async invalidateEmailTokens(userId: string, purpose: EmailTokenPurpose, now: string): Promise<void> {
    const state = await this.store.read();
    for (const token of state.emailTokens) {
      if (token.userId === userId && token.purpose === purpose && !token.usedAt) token.usedAt = now;
    }
    await this.store.write(state);
  }

  async pruneEmailTokens(now: string): Promise<number> {
    const state = await this.store.read();
    const before = state.emailTokens.length;
    state.emailTokens = state.emailTokens.filter((token) => token.expiresAt > now);
    if (state.emailTokens.length !== before) await this.store.write(state);
    return before - state.emailTokens.length;
  }

  async createMcpOAuthClient(input: McpOAuthClient): Promise<void> {
    const state = await this.store.read();
    state.mcpOAuthClients.push(input);
    await this.store.write(state);
  }

  async findMcpOAuthClient(clientId: string): Promise<McpOAuthClient | undefined> {
    return (await this.store.read()).mcpOAuthClients.find((client) => client.clientId === clientId);
  }

  async listMcpOAuthClientsForUser(userId: string, now: string): Promise<McpOAuthClient[]> {
    const state = await this.store.read();
    const activeTokens = state.mcpOAuthRefreshTokens.filter(t => t.userId === userId && !t.revokedAt && t.expiresAt > now);
    const clientIds = [...new Set(activeTokens.map(t => t.clientId))];
    return state.mcpOAuthClients.filter(c => clientIds.includes(c.clientId));
  }

  async revokeMcpOAuthRefreshTokensForClient(clientId: string, userId: string, now: string): Promise<void> {
    const state = await this.store.read();
    for (const token of state.mcpOAuthRefreshTokens) {
      if (token.clientId === clientId && token.userId === userId && !token.revokedAt) token.revokedAt = now;
    }
    await this.store.write(state);
  }

  async createMcpOAuthAuthorizationCode(input: McpOAuthAuthorizationCode): Promise<void> {
    const state = await this.store.read();
    state.mcpOAuthAuthorizationCodes.push(input);
    await this.store.write(state);
  }

  async consumeMcpOAuthAuthorizationCode(codeHash: string, now: string): Promise<McpOAuthAuthorizationCode | undefined> {
    const state = await this.store.read();
    const index = state.mcpOAuthAuthorizationCodes.findIndex((code) => code.codeHash === codeHash && code.expiresAt > now);
    if (index === -1) return undefined;
    const [code] = state.mcpOAuthAuthorizationCodes.splice(index, 1);
    await this.store.write(state);
    return code;
  }

  async createMcpOAuthRefreshToken(input: McpOAuthRefreshToken): Promise<void> {
    const state = await this.store.read();
    state.mcpOAuthRefreshTokens.push(input);
    await this.store.write(state);
  }

  async findMcpOAuthRefreshTokenByHash(tokenHash: string): Promise<McpOAuthRefreshToken | undefined> {
    return (await this.store.read()).mcpOAuthRefreshTokens.find((token) => token.tokenHash === tokenHash);
  }

  async rotateMcpOAuthRefreshToken(tokenHash: string, now: string): Promise<boolean> {
    const state = await this.store.read();
    const token = state.mcpOAuthRefreshTokens.find((item) => item.tokenHash === tokenHash);
    if (!token || token.revokedAt) return false;
    token.revokedAt = now;
    await this.store.write(state);
    return true;
  }

  async revokeMcpOAuthRefreshTokenFamily(familyId: string, now: string): Promise<void> {
    const state = await this.store.read();
    for (const token of state.mcpOAuthRefreshTokens) {
      if (token.familyId === familyId && !token.revokedAt) token.revokedAt = now;
    }
    await this.store.write(state);
  }

  async pruneMcpOAuthState(input: { now: string; unusedClientCreatedBefore: string }): Promise<McpOAuthPruneResult> {
    const state = await this.store.read();
    const before = {
      clients: state.mcpOAuthClients.length,
      codes: state.mcpOAuthAuthorizationCodes.length,
      refreshTokens: state.mcpOAuthRefreshTokens.length
    };
    state.mcpOAuthAuthorizationCodes = state.mcpOAuthAuthorizationCodes.filter((code) => code.expiresAt > input.now);
    state.mcpOAuthRefreshTokens = state.mcpOAuthRefreshTokens.filter((token) => token.expiresAt > input.now);
    const inUse = new Set([...state.mcpOAuthAuthorizationCodes, ...state.mcpOAuthRefreshTokens].map((item) => item.clientId));
    state.mcpOAuthClients = state.mcpOAuthClients.filter((client) => inUse.has(client.clientId) || client.createdAt >= input.unusedClientCreatedBefore);
    const result = {
      clients: before.clients - state.mcpOAuthClients.length,
      codes: before.codes - state.mcpOAuthAuthorizationCodes.length,
      refreshTokens: before.refreshTokens - state.mcpOAuthRefreshTokens.length
    };
    if (result.clients || result.codes || result.refreshTokens) await this.store.write(state);
    return result;
  }

  async listGithubAppConnectionsForUser(userId: string): Promise<GitHubAppConnection[]> {
    return (await this.store.read()).githubAppConnections.filter((connection) => connection.userId === userId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async findGithubAppConnectionForUser(userId: string, mode: GitHubAppConnectionMode, installationIdOrConnectionId: string): Promise<GitHubAppConnection | undefined> {
    return (await this.store.read()).githubAppConnections.find(
      (connection) =>
        connection.userId === userId &&
        connection.mode === mode &&
        (connection.id === installationIdOrConnectionId || connection.installationId === installationIdOrConnectionId)
    );
  }

  async upsertGithubAppConnection(input: GitHubAppConnection): Promise<void> {
    const state = await this.store.read();
    const index = state.githubAppConnections.findIndex(
      (connection) => connection.userId === input.userId && connection.mode === input.mode && connection.installationId === input.installationId
    );
    if (index === -1) state.githubAppConnections.push(input);
    else state.githubAppConnections[index] = input;
    await this.store.write(state);
  }

  async listGithubAppRepositoriesForUser(userId: string): Promise<GitHubAppRepository[]> {
    return (await this.store.read()).githubAppRepositories.filter((repository) => repository.userId === userId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async listGithubAppRepositoriesForConnection(connectionId: string): Promise<GitHubAppRepository[]> {
    return (await this.store.read()).githubAppRepositories.filter((repository) => repository.connectionId === connectionId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async replaceGithubAppRepositoriesForConnection(connectionId: string, repositories: GitHubAppRepository[]): Promise<void> {
    const state = await this.store.read();
    state.githubAppRepositories = state.githubAppRepositories.filter((repository) => repository.connectionId !== connectionId);
    state.githubAppRepositories.push(...repositories);
    await this.store.write(state);
  }
}
