// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod/v4";
import { publicUser } from "../shared/auth.js";
import { defaultServiceSettings } from "../shared/admin.js";
import { withLiveness } from "../shared/controlPlane.js";
import type {
  AdminCounts,
  AdminListInput,
  AdminRepository,
  AuthRepository,
  GitHubConnectionRepository,
  McpOAuthPruneResult,
  McpOAuthRepository,
  OAuthUserInput,
  RuntimeRepository,
  UsageWindow
} from "../shared/repository.js";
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
  ServiceSettings,
  SetupCode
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
  updatedAt: z.string(),
  termsAcceptedAt: z.string().optional(),
  termsVersion: z.string().optional(),
  suspendedAt: z.string().optional(),
  suspensionReason: z.string().optional()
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

const adminAuditEntrySchema: z.ZodType<AdminAuditEntry> = z.object({
  id: z.string(),
  createdAt: z.string(),
  adminEmail: z.string(),
  action: z.string(),
  target: z.string(),
  reason: z.string().optional()
});

const setupCodeSchema = z.object({
  codeHash: z.string(),
  userId: z.string(),
  runtimeId: z.string(),
  challenge: z.string().nullable().default(null),
  createdAt: z.string(),
  expiresAt: z.string()
});

const controlPlaneStateSchema: z.ZodType<ControlPlaneState> = z.object({
  runtimes: z.array(runtimeRegistrationSchema).default([]),
  runtimeConnectorTokens: z.array(runtimeConnectorTokenSchema).default([]),
  users: z.array(controlPlaneUserSchema).default([]),
  sessions: z.array(controlPlaneSessionSchema).default([]),
  oauthStates: z.array(oauthStateSchema).default([]),
  passwordCredentials: z.array(passwordCredentialSchema).default([]),
  emailTokens: z.array(emailTokenSchema).default([]),
  setupCodes: z.array(setupCodeSchema).default([]),
  mcpOAuthClients: z.array(mcpOAuthClientSchema).default([]),
  mcpOAuthAuthorizationCodes: z.array(mcpOAuthAuthorizationCodeSchema).default([]),
  mcpOAuthRefreshTokens: z.array(mcpOAuthRefreshTokenSchema).default([]),
  githubAppConnections: z.array(githubAppConnectionSchema).default([]),
  githubAppRepositories: z.array(githubAppRepositorySchema).default([]),
  serviceSettings: z.object({ signupsOpen: z.boolean(), relayPaused: z.boolean(), maxRuntimesPerUser: z.number().int().nullable().default(null) }).default(defaultServiceSettings),
  runtimeUsage: z.array(z.object({ runtimeId: z.string(), day: z.string(), requests: z.number() })).default([]),
  adminAuditLog: z.array(adminAuditEntrySchema).default([])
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
    setupCodes: [],
    mcpOAuthClients: [],
    mcpOAuthAuthorizationCodes: [],
    mcpOAuthRefreshTokens: [],
    githubAppConnections: [],
    githubAppRepositories: [],
    serviceSettings: { ...defaultServiceSettings },
    runtimeUsage: [],
    adminAuditLog: []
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
    // Concurrent requests can write in the same millisecond, so the name needs more than a timestamp.
    const tempPath = `${this.statePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(tempPath, JSON.stringify(state, null, 2), { mode: 0o600 });
    await fs.rename(tempPath, this.statePath);
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export class JsonRuntimeRepository implements RuntimeRepository, AuthRepository, McpOAuthRepository, GitHubConnectionRepository, AdminRepository {
  private readonly store: ControlPlaneStateStore;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(statePath: string) {
    this.store = new ControlPlaneStateStore(statePath);
  }

  // Every change reads the whole state file and writes it back, so changes run one at a time.
  // Otherwise two requests could both use a one-time code, or one could undo the other's write.
  private oneAtATime<T>(run: () => Promise<T>): Promise<T> {
    const result = this.writing.then(run, run);
    this.writing = result.catch(() => undefined);
    return result;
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

  createRuntime(runtime: RuntimeRegistration): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      state.runtimes.push(runtime);
      await this.store.write(state);
    });
  }

  updateRuntime(runtime: RuntimeRegistration): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      const index = state.runtimes.findIndex((item) => item.id === runtime.id);
      if (index === -1) state.runtimes.push(runtime);
      else state.runtimes[index] = runtime;
      await this.store.write(state);
    });
  }

  refreshConnector(runtimeId: string, targetUrl: string, now: string): Promise<boolean> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      const runtime = state.runtimes.find((item) => item.id === runtimeId);
      if (!runtime || runtime.targetUrl !== targetUrl || runtime.status !== "connected") return false;
      runtime.updatedAt = now;
      runtime.targetUpdatedAt = now;
      await this.store.write(state);
      return true;
    });
  }

  createRuntimeConnectorToken(input: RuntimeConnectorToken): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      state.runtimeConnectorTokens.push(input);
      await this.store.write(state);
    });
  }

  createSetupCode(input: SetupCode): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      state.setupCodes.push(input);
      await this.store.write(state);
    });
  }

  consumeSetupCode(codeHash: string, now: string): Promise<SetupCode | undefined> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      const code = state.setupCodes.find((item) => item.codeHash === codeHash);
      if (!code) return undefined;
      state.setupCodes = state.setupCodes.filter((item) => item !== code);
      await this.store.write(state);
      return code.expiresAt > now ? code : undefined;
    });
  }

  pruneSetupCodes(now: string): Promise<number> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      const before = state.setupCodes.length;
      state.setupCodes = state.setupCodes.filter((code) => code.expiresAt > now);
      if (state.setupCodes.length !== before) await this.store.write(state);
      return before - state.setupCodes.length;
    });
  }

  async findRuntimeConnectorToken(runtimeId: string, tokenHash: string): Promise<RuntimeConnectorToken | undefined> {
    return (await this.store.read()).runtimeConnectorTokens.find((token) => token.runtimeId === runtimeId && token.tokenHash === tokenHash && !token.revokedAt);
  }

  revokeRuntimeConnectorTokens(runtimeId: string, now: string): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      for (const token of state.runtimeConnectorTokens) {
        if (token.runtimeId === runtimeId && !token.revokedAt) token.revokedAt = now;
      }
      state.setupCodes = state.setupCodes.filter((code) => code.runtimeId !== runtimeId);
      await this.store.write(state);
    });
  }

  markRuntimeConnectorTokenUsed(tokenHash: string, now: string): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      const token = state.runtimeConnectorTokens.find((item) => item.tokenHash === tokenHash);
      if (token) token.lastUsedAt = now;
      await this.store.write(state);
    });
  }

  revokeMcpOAuthRefreshTokensForRuntime(runtimeId: string, now: string): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      for (const token of state.mcpOAuthRefreshTokens) {
        if (token.runtimeId === runtimeId && !token.revokedAt) token.revokedAt = now;
      }
      await this.store.write(state);
    });
  }

  upsertOAuthUser(input: OAuthUserInput): Promise<ControlPlaneUser> {
    return this.oneAtATime(async () => {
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
    });
  }

  async findUserById(userId: string): Promise<ControlPlaneUser | undefined> {
    return (await this.store.read()).users.find((user) => user.id === userId);
  }

  async findUserByProvider(provider: string, providerUserId: string): Promise<ControlPlaneUser | undefined> {
    return (await this.store.read()).users.find((user) => user.provider === provider && user.providerUserId === providerUserId);
  }

  recordTermsAcceptance(userId: string, version: string, now: string): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      const user = state.users.find((item) => item.id === userId);
      if (!user) return;
      Object.assign(user, { termsAcceptedAt: now, termsVersion: version, updatedAt: now });
      await this.store.write(state);
    });
  }

  createSession(input: ControlPlaneSession): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      state.sessions.push(input);
      await this.store.write(state);
    });
  }

  findSessionByTokenHash(tokenHash: string, now: string): Promise<AuthenticatedSession | undefined> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      const session = state.sessions.find((item) => item.tokenHash === tokenHash && item.expiresAt > now);
      if (!session) return undefined;
      const user = state.users.find((item) => item.id === session.userId);
      if (!user || user.suspendedAt) return undefined;
      session.lastSeenAt = now;
      await this.store.write(state);
      return {
        session,
        user: publicUser(user)
      };
    });
  }

  deleteSessionByTokenHash(tokenHash: string): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      state.sessions = state.sessions.filter((session) => session.tokenHash !== tokenHash);
      await this.store.write(state);
    });
  }

  async listSessionsForUser(userId: string, now: string): Promise<ControlPlaneSession[]> {
    return (await this.store.read()).sessions.filter(s => s.userId === userId && s.expiresAt > now).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  deleteSessionById(sessionId: string): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      state.sessions = state.sessions.filter(s => s.id !== sessionId);
      await this.store.write(state);
    });
  }

  createOAuthState(input: OAuthState): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      state.oauthStates.push(input);
      await this.store.write(state);
    });
  }

  consumeOAuthState(stateId: string, provider: string, now: string): Promise<OAuthState | undefined> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      const index = state.oauthStates.findIndex((item) => item.state === stateId && item.provider === provider && item.expiresAt > now);
      if (index === -1) return undefined;
      const [oauthState] = state.oauthStates.splice(index, 1);
      await this.store.write(state);
      return oauthState;
    });
  }

  async findPasswordCredentialByEmail(email: string): Promise<PasswordCredential | undefined> {
    return (await this.store.read()).passwordCredentials.find((credential) => credential.email === email);
  }

  createPasswordCredential(user: ControlPlaneUser, credential: PasswordCredential): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      state.users.push(user);
      state.passwordCredentials.push(credential);
      await this.store.write(state);
    });
  }

  updatePasswordCredential(credential: PasswordCredential): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      const index = state.passwordCredentials.findIndex((item) => item.userId === credential.userId);
      if (index === -1) state.passwordCredentials.push(credential);
      else state.passwordCredentials[index] = credential;
      await this.store.write(state);
    });
  }

  async findPasswordCredentialByUserId(userId: string): Promise<PasswordCredential | undefined> {
    return (await this.store.read()).passwordCredentials.find((credential) => credential.userId === userId);
  }

  deleteSessionsForUser(userId: string): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      state.sessions = state.sessions.filter((session) => session.userId !== userId);
      await this.store.write(state);
    });
  }

  createEmailToken(input: EmailToken): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      state.emailTokens.push(input);
      await this.store.write(state);
    });
  }

  async findEmailToken(tokenHash: string): Promise<EmailToken | undefined> {
    return (await this.store.read()).emailTokens.find((token) => token.tokenHash === tokenHash);
  }

  async findLatestEmailToken(userId: string, purpose: EmailTokenPurpose): Promise<EmailToken | undefined> {
    return (await this.store.read()).emailTokens
      .filter((token) => token.userId === userId && token.purpose === purpose)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  }

  consumeEmailToken(tokenHash: string, purpose: EmailTokenPurpose, now: string): Promise<EmailToken | undefined> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      const token = state.emailTokens.find((item) => item.tokenHash === tokenHash && item.purpose === purpose && !item.usedAt && item.expiresAt > now);
      if (!token) return undefined;
      token.usedAt = now;
      await this.store.write(state);
      return token;
    });
  }

  invalidateEmailTokens(userId: string, purpose: EmailTokenPurpose, now: string): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      for (const token of state.emailTokens) {
        if (token.userId === userId && token.purpose === purpose && !token.usedAt) token.usedAt = now;
      }
      await this.store.write(state);
    });
  }

  pruneEmailTokens(now: string): Promise<number> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      const before = state.emailTokens.length;
      state.emailTokens = state.emailTokens.filter((token) => token.expiresAt > now);
      if (state.emailTokens.length !== before) await this.store.write(state);
      return before - state.emailTokens.length;
    });
  }

  createMcpOAuthClient(input: McpOAuthClient): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      state.mcpOAuthClients.push(input);
      await this.store.write(state);
    });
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

  revokeMcpOAuthRefreshTokensForClient(clientId: string, userId: string, now: string): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      for (const token of state.mcpOAuthRefreshTokens) {
        if (token.clientId === clientId && token.userId === userId && !token.revokedAt) token.revokedAt = now;
      }
      await this.store.write(state);
    });
  }

  createMcpOAuthAuthorizationCode(input: McpOAuthAuthorizationCode): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      state.mcpOAuthAuthorizationCodes.push(input);
      await this.store.write(state);
    });
  }

  consumeMcpOAuthAuthorizationCode(codeHash: string, now: string): Promise<McpOAuthAuthorizationCode | undefined> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      const index = state.mcpOAuthAuthorizationCodes.findIndex((code) => code.codeHash === codeHash && code.expiresAt > now);
      if (index === -1) return undefined;
      const [code] = state.mcpOAuthAuthorizationCodes.splice(index, 1);
      await this.store.write(state);
      return code;
    });
  }

  createMcpOAuthRefreshToken(input: McpOAuthRefreshToken): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      state.mcpOAuthRefreshTokens.push(input);
      await this.store.write(state);
    });
  }

  async findMcpOAuthRefreshTokenByHash(tokenHash: string): Promise<McpOAuthRefreshToken | undefined> {
    return (await this.store.read()).mcpOAuthRefreshTokens.find((token) => token.tokenHash === tokenHash);
  }

  rotateMcpOAuthRefreshToken(tokenHash: string, now: string): Promise<boolean> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      const token = state.mcpOAuthRefreshTokens.find((item) => item.tokenHash === tokenHash);
      if (!token || token.revokedAt) return false;
      token.revokedAt = now;
      await this.store.write(state);
      return true;
    });
  }

  revokeMcpOAuthRefreshTokenFamily(familyId: string, now: string): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      for (const token of state.mcpOAuthRefreshTokens) {
        if (token.familyId === familyId && !token.revokedAt) token.revokedAt = now;
      }
      await this.store.write(state);
    });
  }

  pruneMcpOAuthState(input: { now: string; unusedClientCreatedBefore: string }): Promise<McpOAuthPruneResult> {
    return this.oneAtATime(async () => {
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
    });
  }

  async getServiceSettings(): Promise<ServiceSettings> {
    return (await this.store.read()).serviceSettings;
  }

  setServiceSettings(settings: ServiceSettings): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      state.serviceSettings = { ...settings };
      await this.store.write(state);
    });
  }

  incrementRuntimeUsage(runtimeId: string, day: string): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      const row = state.runtimeUsage.find((item) => item.runtimeId === runtimeId && item.day === day);
      if (row) row.requests += 1;
      else state.runtimeUsage.push({ runtimeId, day, requests: 1 });
      await this.store.write(state);
    });
  }

  pruneRuntimeUsage(beforeDay: string): Promise<number> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      const before = state.runtimeUsage.length;
      state.runtimeUsage = state.runtimeUsage.filter((row) => row.day >= beforeDay);
      if (state.runtimeUsage.length !== before) await this.store.write(state);
      return before - state.runtimeUsage.length;
    });
  }

  async adminCounts(input: UsageWindow & { connectedSince: string }): Promise<AdminCounts> {
    const state = await this.store.read();
    const active = state.runtimes.filter((runtime) => runtime.status !== "revoked");
    const requests = (from: (day: string) => boolean) => state.runtimeUsage.filter((row) => from(row.day)).reduce((sum, row) => sum + row.requests, 0);
    return {
      users: state.users.length,
      runtimes: active.length,
      connectedRuntimes: active.filter((runtime) => runtime.status === "connected" && (runtime.targetUpdatedAt ?? "") >= input.connectedSince).length,
      requestsToday: requests((day) => day === input.today),
      requestsWeek: requests((day) => day >= input.weekStart)
    };
  }

  async listUsersForAdmin(input: AdminListInput): Promise<{ items: AdminUser[]; total: number }> {
    const state = await this.store.read();
    const search = input.search;
    const matches = state.users
      .filter((user) => !search || (user.email ?? "").toLowerCase().includes(search) || user.name.toLowerCase().includes(search))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const items = matches.slice(input.offset, input.offset + input.limit).map((user) => {
      const credential = state.passwordCredentials.find((item) => item.userId === user.id);
      const lastActiveAt = state.sessions
        .filter((session) => session.userId === user.id)
        .map((session) => session.lastSeenAt)
        .sort()
        .at(-1);
      return {
        id: user.id,
        email: user.email,
        name: user.name,
        createdAt: user.createdAt,
        emailVerified: credential ? Boolean(credential.emailVerifiedAt) : Boolean(user.email),
        termsAcceptedAt: user.termsAcceptedAt,
        runtimes: state.runtimes.filter((runtime) => runtime.userId === user.id && runtime.status !== "revoked").length,
        lastActiveAt,
        suspendedAt: user.suspendedAt,
        suspensionReason: user.suspensionReason
      };
    });
    return { items, total: matches.length };
  }

  async listRuntimesForAdmin(input: AdminListInput & UsageWindow): Promise<{ items: AdminRuntime[]; total: number }> {
    const state = await this.store.read();
    const search = input.search;
    const ownerEmail = (userId: string) => state.users.find((user) => user.id === userId)?.email;
    const matches = state.runtimes
      .filter((runtime) => runtime.status !== "revoked")
      .filter((runtime) => !search || runtime.slug.includes(search) || (ownerEmail(runtime.userId) ?? "").toLowerCase().includes(search))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const requests = (runtimeId: string, from: (day: string) => boolean) =>
      state.runtimeUsage.filter((row) => row.runtimeId === runtimeId && from(row.day)).reduce((sum, row) => sum + row.requests, 0);
    const items = matches.slice(input.offset, input.offset + input.limit).map((record) => {
      const runtime = withLiveness(record);
      return {
        id: runtime.id,
        slug: runtime.slug,
        publicUrl: runtime.publicUrl,
        userId: runtime.userId,
        ownerEmail: ownerEmail(runtime.userId),
        status: runtime.status,
        lastSeenAt: runtime.targetUpdatedAt,
        createdAt: runtime.createdAt,
        requestsToday: requests(runtime.id, (day) => day === input.today),
        requestsWeek: requests(runtime.id, (day) => day >= input.weekStart)
      };
    });
    return { items, total: matches.length };
  }

  async findRuntimeById(runtimeId: string): Promise<RuntimeRegistration | undefined> {
    return (await this.store.read()).runtimes.find((runtime) => runtime.id === runtimeId);
  }

  updateUserSuspension(userId: string, suspension: { suspendedAt: string; reason: string } | undefined, now: string): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      const user = state.users.find((item) => item.id === userId);
      if (!user) return;
      Object.assign(user, { suspendedAt: suspension?.suspendedAt, suspensionReason: suspension?.reason, updatedAt: now });
      await this.store.write(state);
    });
  }

  createAdminAuditEntry(entry: AdminAuditEntry): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      state.adminAuditLog.push(entry);
      await this.store.write(state);
    });
  }

  async listAdminAuditEntries(limit: number): Promise<AdminAuditEntry[]> {
    const entries = (await this.store.read()).adminAuditLog;
    return [...entries].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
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

  upsertGithubAppConnection(input: GitHubAppConnection): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      const index = state.githubAppConnections.findIndex(
        (connection) => connection.userId === input.userId && connection.mode === input.mode && connection.installationId === input.installationId
      );
      if (index === -1) state.githubAppConnections.push(input);
      else state.githubAppConnections[index] = input;
      await this.store.write(state);
    });
  }

  async listGithubAppRepositoriesForUser(userId: string): Promise<GitHubAppRepository[]> {
    return (await this.store.read()).githubAppRepositories.filter((repository) => repository.userId === userId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async listGithubAppRepositoriesForConnection(connectionId: string): Promise<GitHubAppRepository[]> {
    return (await this.store.read()).githubAppRepositories.filter((repository) => repository.connectionId === connectionId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  replaceGithubAppRepositoriesForConnection(connectionId: string, repositories: GitHubAppRepository[]): Promise<void> {
    return this.oneAtATime(async () => {
      const state = await this.store.read();
      state.githubAppRepositories = state.githubAppRepositories.filter((repository) => repository.connectionId !== connectionId);
      state.githubAppRepositories.push(...repositories);
      await this.store.write(state);
    });
  }
}
