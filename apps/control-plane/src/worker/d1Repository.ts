// SPDX-License-Identifier: Apache-2.0
import { and, desc, eq, gt, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { AuthRepository, GitHubConnectionRepository, McpOAuthPruneResult, McpOAuthRepository, OAuthUserInput, RuntimeRepository } from "../shared/repository.js";
import {
  emailTokens,
  githubAppConnections,
  githubAppRepositories,
  mcpOAuthAuthorizationCodes,
  mcpOAuthClients,
  mcpOAuthRefreshTokens,
  oauthStates,
  passwordCredentials,
  runtimeConnectorTokens,
  runtimeRegistrations,
  sessions,
  users
} from "../shared/schema.js";
import { runtimeFromRecord, runtimeToRecord } from "../shared/runtimeMapper.js";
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
import { publicUser } from "../shared/auth.js";

const GITHUB_REPOSITORY_INSERT_CHUNK_SIZE = 5;

export class D1RuntimeRepository implements RuntimeRepository, AuthRepository, McpOAuthRepository, GitHubConnectionRepository {
  private readonly db;

  constructor(database: D1Database) {
    this.db = drizzle(database);
  }

  async listRuntimesForUser(userId: string): Promise<RuntimeRegistration[]> {
    const rows = await this.db.select().from(runtimeRegistrations).where(eq(runtimeRegistrations.userId, userId)).orderBy(desc(runtimeRegistrations.createdAt));
    return rows.map(runtimeFromRecord);
  }

  async countActiveRuntimes(): Promise<number> {
    const rows = await this.db.select().from(runtimeRegistrations).where(ne(runtimeRegistrations.status, "revoked"));
    return rows.length;
  }

  async findRuntimeForUser(userId: string, runtimeIdOrSlug: string): Promise<RuntimeRegistration | undefined> {
    const [row] = await this.db
      .select()
      .from(runtimeRegistrations)
      .where(and(eq(runtimeRegistrations.userId, userId), or(eq(runtimeRegistrations.id, runtimeIdOrSlug), eq(runtimeRegistrations.slug, runtimeIdOrSlug))))
      .limit(1);
    return row ? runtimeFromRecord(row) : undefined;
  }

  async findRuntimeByResourceForUser(userId: string, resource: string): Promise<RuntimeRegistration | undefined> {
    const publicUrl = resource.replace(/\/mcp$/, "");
    const [row] = await this.db
      .select()
      .from(runtimeRegistrations)
      .where(and(eq(runtimeRegistrations.userId, userId), eq(runtimeRegistrations.publicUrl, publicUrl), ne(runtimeRegistrations.status, "revoked")))
      .limit(1);
    return row ? runtimeFromRecord(row) : undefined;
  }

  async findActiveRuntimeBySlug(slug: string): Promise<RuntimeRegistration | undefined> {
    const [row] = await this.db
      .select()
      .from(runtimeRegistrations)
      .where(and(eq(runtimeRegistrations.slug, slug), ne(runtimeRegistrations.status, "revoked")))
      .limit(1);
    return row ? runtimeFromRecord(row) : undefined;
  }

  async findLatestRuntimeBySlug(slug: string): Promise<RuntimeRegistration | undefined> {
    const [row] = await this.db
      .select()
      .from(runtimeRegistrations)
      .where(eq(runtimeRegistrations.slug, slug))
      .orderBy(desc(runtimeRegistrations.updatedAt))
      .limit(1);
    return row ? runtimeFromRecord(row) : undefined;
  }

  async findRuntimeByPublicHostname(hostname: string): Promise<RuntimeRegistration | undefined> {
    const [row] = await this.db
      .select()
      .from(runtimeRegistrations)
      .where(and(eq(runtimeRegistrations.hostname, hostname.toLowerCase()), ne(runtimeRegistrations.status, "revoked")))
      .limit(1);
    return row ? runtimeFromRecord(row) : undefined;
  }

  async createRuntime(runtime: RuntimeRegistration): Promise<void> {
    await this.db.insert(runtimeRegistrations).values(runtimeToRecord(runtime));
  }

  async updateRuntime(runtime: RuntimeRegistration): Promise<void> {
    await this.db.update(runtimeRegistrations).set(runtimeToRecord(runtime)).where(eq(runtimeRegistrations.id, runtime.id));
  }

  async createRuntimeConnectorToken(input: RuntimeConnectorToken): Promise<void> {
    await this.db.insert(runtimeConnectorTokens).values({
      ...input,
      lastUsedAt: input.lastUsedAt ?? null,
      revokedAt: input.revokedAt ?? null
    });
  }

  async findRuntimeConnectorToken(runtimeId: string, tokenHash: string): Promise<RuntimeConnectorToken | undefined> {
    const [row] = await this.db
      .select()
      .from(runtimeConnectorTokens)
      .where(and(eq(runtimeConnectorTokens.runtimeId, runtimeId), eq(runtimeConnectorTokens.tokenHash, tokenHash)))
      .limit(1);
    return row && !row.revokedAt ? row : undefined;
  }

  async revokeRuntimeConnectorTokens(runtimeId: string, now: string): Promise<void> {
    await this.db.update(runtimeConnectorTokens).set({ revokedAt: now }).where(eq(runtimeConnectorTokens.runtimeId, runtimeId));
  }

  async markRuntimeConnectorTokenUsed(tokenHash: string, now: string): Promise<void> {
    await this.db.update(runtimeConnectorTokens).set({ lastUsedAt: now }).where(eq(runtimeConnectorTokens.tokenHash, tokenHash));
  }

  async revokeMcpOAuthRefreshTokensForRuntime(runtimeId: string, now: string): Promise<void> {
    await this.db
      .update(mcpOAuthRefreshTokens)
      .set({ revokedAt: now })
      .where(and(eq(mcpOAuthRefreshTokens.runtimeId, runtimeId), isNull(mcpOAuthRefreshTokens.revokedAt)));
  }

  async upsertOAuthUser(input: OAuthUserInput): Promise<ControlPlaneUser> {
    const now = new Date().toISOString();
    const [existing] = await this.db
      .select()
      .from(users)
      .where(and(eq(users.provider, input.provider), eq(users.providerUserId, input.providerUserId)))
      .limit(1);
    if (existing) {
      const next = {
        ...existing,
        email: input.email ?? null,
        name: input.name,
        avatarUrl: input.avatarUrl ?? null,
        updatedAt: now
      };
      await this.db.update(users).set(next).where(eq(users.id, existing.id));
      return userFromRecord(next);
    }
    const user = {
      id: `user_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
      provider: input.provider,
      providerUserId: input.providerUserId,
      email: input.email ?? null,
      name: input.name,
      avatarUrl: input.avatarUrl ?? null,
      createdAt: now,
      updatedAt: now
    };
    await this.db.insert(users).values(user);
    return userFromRecord(user);
  }

  async findUserById(userId: string): Promise<ControlPlaneUser | undefined> {
    const [user] = await this.db.select().from(users).where(eq(users.id, userId)).limit(1);
    return user ? userFromRecord(user) : undefined;
  }

  async createSession(input: ControlPlaneSession): Promise<void> {
    await this.db.insert(sessions).values(input);
  }

  async findSessionByTokenHash(tokenHash: string, now: string): Promise<AuthenticatedSession | undefined> {
    const [session] = await this.db.select().from(sessions).where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, now))).limit(1);
    if (!session) return undefined;
    const [user] = await this.db.select().from(users).where(eq(users.id, session.userId)).limit(1);
    if (!user) return undefined;
    await this.db.update(sessions).set({ lastSeenAt: now }).where(eq(sessions.id, session.id));
    return {
      session: { ...session, lastSeenAt: now },
      user: publicUser(userFromRecord(user))
    };
  }

  async deleteSessionByTokenHash(tokenHash: string): Promise<void> {
    await this.db.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
  }

  async listSessionsForUser(userId: string, now: string): Promise<ControlPlaneSession[]> {
    return this.db.select().from(sessions).where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, now))).orderBy(desc(sessions.createdAt));
  }

  async deleteSessionById(sessionId: string): Promise<void> {
    await this.db.delete(sessions).where(eq(sessions.id, sessionId));
  }

  async createOAuthState(input: OAuthState): Promise<void> {
    await this.db.insert(oauthStates).values(input);
  }

  async consumeOAuthState(state: string, provider: string, now: string): Promise<OAuthState | undefined> {
    const [row] = await this.db.select().from(oauthStates).where(and(eq(oauthStates.state, state), eq(oauthStates.provider, provider), gt(oauthStates.expiresAt, now))).limit(1);
    await this.db.delete(oauthStates).where(eq(oauthStates.state, state));
    return row;
  }

  async findPasswordCredentialByEmail(email: string): Promise<PasswordCredential | undefined> {
    const [row] = await this.db.select().from(passwordCredentials).where(eq(passwordCredentials.email, email)).limit(1);
    return row;
  }

  async createPasswordCredential(user: ControlPlaneUser, credential: PasswordCredential): Promise<void> {
    await this.db.insert(users).values({
      ...user,
      email: user.email ?? null,
      avatarUrl: user.avatarUrl ?? null
    });
    await this.db.insert(passwordCredentials).values({
      ...credential,
      lockedUntil: credential.lockedUntil ?? null
    });
  }

  async updatePasswordCredential(credential: PasswordCredential): Promise<void> {
    await this.db
      .update(passwordCredentials)
      .set({
        ...credential,
        lockedUntil: credential.lockedUntil ?? null
      })
      .where(eq(passwordCredentials.userId, credential.userId));
  }

  async findPasswordCredentialByUserId(userId: string): Promise<PasswordCredential | undefined> {
    const [row] = await this.db.select().from(passwordCredentials).where(eq(passwordCredentials.userId, userId)).limit(1);
    return row;
  }

  async deleteSessionsForUser(userId: string): Promise<void> {
    await this.db.delete(sessions).where(eq(sessions.userId, userId));
  }

  async createEmailToken(input: EmailToken): Promise<void> {
    await this.db.insert(emailTokens).values(input);
  }

  async findEmailToken(tokenHash: string): Promise<EmailToken | undefined> {
    const [row] = await this.db.select().from(emailTokens).where(eq(emailTokens.tokenHash, tokenHash)).limit(1);
    return row;
  }

  async findLatestEmailToken(userId: string, purpose: EmailTokenPurpose): Promise<EmailToken | undefined> {
    const [row] = await this.db
      .select()
      .from(emailTokens)
      .where(and(eq(emailTokens.userId, userId), eq(emailTokens.purpose, purpose)))
      .orderBy(desc(emailTokens.createdAt))
      .limit(1);
    return row;
  }

  async consumeEmailToken(tokenHash: string, purpose: EmailTokenPurpose, now: string): Promise<EmailToken | undefined> {
    const [row] = await this.db
      .update(emailTokens)
      .set({ usedAt: now })
      .where(and(eq(emailTokens.tokenHash, tokenHash), eq(emailTokens.purpose, purpose), isNull(emailTokens.usedAt), gt(emailTokens.expiresAt, now)))
      .returning();
    return row;
  }

  async invalidateEmailTokens(userId: string, purpose: EmailTokenPurpose, now: string): Promise<void> {
    await this.db
      .update(emailTokens)
      .set({ usedAt: now })
      .where(and(eq(emailTokens.userId, userId), eq(emailTokens.purpose, purpose), isNull(emailTokens.usedAt)));
  }

  async pruneEmailTokens(now: string): Promise<number> {
    const result = await this.db.delete(emailTokens).where(lte(emailTokens.expiresAt, now));
    return result.meta.changes;
  }

  async createMcpOAuthClient(input: McpOAuthClient): Promise<void> {
    await this.db.insert(mcpOAuthClients).values(input);
  }

  async findMcpOAuthClient(clientId: string): Promise<McpOAuthClient | undefined> {
    const [row] = await this.db.select().from(mcpOAuthClients).where(eq(mcpOAuthClients.clientId, clientId)).limit(1);
    return row;
  }

  async listMcpOAuthClientsForUser(userId: string, now: string): Promise<McpOAuthClient[]> {
    const tokens = await this.db.select().from(mcpOAuthRefreshTokens).where(and(eq(mcpOAuthRefreshTokens.userId, userId), gt(mcpOAuthRefreshTokens.expiresAt, now))).orderBy(desc(mcpOAuthRefreshTokens.createdAt));
    const clientIds = [...new Set(tokens.filter(t => !t.revokedAt).map(t => t.clientId))];
    if (!clientIds.length) return [];
    const clients: McpOAuthClient[] = [];
    for (const clientId of clientIds) {
      const [client] = await this.db.select().from(mcpOAuthClients).where(eq(mcpOAuthClients.clientId, clientId)).limit(1);
      if (client) clients.push(client);
    }
    return clients;
  }

  async revokeMcpOAuthRefreshTokensForClient(clientId: string, userId: string, now: string): Promise<void> {
    await this.db
      .update(mcpOAuthRefreshTokens)
      .set({ revokedAt: now })
      .where(and(eq(mcpOAuthRefreshTokens.clientId, clientId), eq(mcpOAuthRefreshTokens.userId, userId)));
  }

  async createMcpOAuthAuthorizationCode(input: McpOAuthAuthorizationCode): Promise<void> {
    await this.db.insert(mcpOAuthAuthorizationCodes).values(input);
  }

  async consumeMcpOAuthAuthorizationCode(codeHash: string, now: string): Promise<McpOAuthAuthorizationCode | undefined> {
    const [row] = await this.db.select().from(mcpOAuthAuthorizationCodes).where(and(eq(mcpOAuthAuthorizationCodes.codeHash, codeHash), gt(mcpOAuthAuthorizationCodes.expiresAt, now))).limit(1);
    await this.db.delete(mcpOAuthAuthorizationCodes).where(eq(mcpOAuthAuthorizationCodes.codeHash, codeHash));
    return row;
  }

  async createMcpOAuthRefreshToken(input: McpOAuthRefreshToken): Promise<void> {
    await this.db.insert(mcpOAuthRefreshTokens).values(input);
  }

  async findMcpOAuthRefreshTokenByHash(tokenHash: string): Promise<McpOAuthRefreshToken | undefined> {
    const [row] = await this.db.select().from(mcpOAuthRefreshTokens).where(eq(mcpOAuthRefreshTokens.tokenHash, tokenHash)).limit(1);
    return row;
  }

  async rotateMcpOAuthRefreshToken(tokenHash: string, now: string): Promise<boolean> {
    const rows = await this.db
      .update(mcpOAuthRefreshTokens)
      .set({ revokedAt: now })
      .where(and(eq(mcpOAuthRefreshTokens.tokenHash, tokenHash), isNull(mcpOAuthRefreshTokens.revokedAt)))
      .returning({ tokenHash: mcpOAuthRefreshTokens.tokenHash });
    return rows.length > 0;
  }

  async revokeMcpOAuthRefreshTokenFamily(familyId: string, now: string): Promise<void> {
    await this.db
      .update(mcpOAuthRefreshTokens)
      .set({ revokedAt: now })
      .where(and(eq(mcpOAuthRefreshTokens.familyId, familyId), isNull(mcpOAuthRefreshTokens.revokedAt)));
  }

  async pruneMcpOAuthState(input: { now: string; unusedClientCreatedBefore: string }): Promise<McpOAuthPruneResult> {
    const codes = await this.db.delete(mcpOAuthAuthorizationCodes).where(lte(mcpOAuthAuthorizationCodes.expiresAt, input.now));
    const refreshTokens = await this.db.delete(mcpOAuthRefreshTokens).where(lte(mcpOAuthRefreshTokens.expiresAt, input.now));
    const clients = await this.db
      .delete(mcpOAuthClients)
      .where(
        and(
          lt(mcpOAuthClients.createdAt, input.unusedClientCreatedBefore),
          sql`not exists (select 1 from ${mcpOAuthAuthorizationCodes} where ${mcpOAuthAuthorizationCodes}."client_id" = ${mcpOAuthClients}."client_id")`,
          sql`not exists (select 1 from ${mcpOAuthRefreshTokens} where ${mcpOAuthRefreshTokens}."client_id" = ${mcpOAuthClients}."client_id")`
        )
      );
    return { clients: clients.meta.changes, codes: codes.meta.changes, refreshTokens: refreshTokens.meta.changes };
  }

  async listGithubAppConnectionsForUser(userId: string): Promise<GitHubAppConnection[]> {
    const rows = await this.db.select().from(githubAppConnections).where(eq(githubAppConnections.userId, userId)).orderBy(desc(githubAppConnections.updatedAt));
    return rows.map(githubConnectionFromRecord);
  }

  async findGithubAppConnectionForUser(userId: string, mode: GitHubAppConnectionMode, installationIdOrConnectionId: string): Promise<GitHubAppConnection | undefined> {
    const [row] = await this.db
      .select()
      .from(githubAppConnections)
      .where(
        and(
          eq(githubAppConnections.userId, userId),
          eq(githubAppConnections.mode, mode),
          or(eq(githubAppConnections.id, installationIdOrConnectionId), eq(githubAppConnections.installationId, installationIdOrConnectionId))
        )
      )
      .limit(1);
    return row ? githubConnectionFromRecord(row) : undefined;
  }

  async upsertGithubAppConnection(input: GitHubAppConnection): Promise<void> {
    const existing = await this.findGithubAppConnectionForUser(input.userId, input.mode, input.installationId);
    const record = githubConnectionToRecord(input);
    if (existing) await this.db.update(githubAppConnections).set(record).where(eq(githubAppConnections.id, existing.id));
    else await this.db.insert(githubAppConnections).values(record);
  }

  async listGithubAppRepositoriesForUser(userId: string): Promise<GitHubAppRepository[]> {
    const rows = await this.db.select().from(githubAppRepositories).where(eq(githubAppRepositories.userId, userId)).orderBy(desc(githubAppRepositories.updatedAt));
    return rows.map(githubRepositoryFromRecord);
  }

  async listGithubAppRepositoriesForConnection(connectionId: string): Promise<GitHubAppRepository[]> {
    const rows = await this.db.select().from(githubAppRepositories).where(eq(githubAppRepositories.connectionId, connectionId)).orderBy(desc(githubAppRepositories.updatedAt));
    return rows.map(githubRepositoryFromRecord);
  }

  async replaceGithubAppRepositoriesForConnection(connectionId: string, repositories: GitHubAppRepository[]): Promise<void> {
    await this.db.delete(githubAppRepositories).where(eq(githubAppRepositories.connectionId, connectionId));
    for (let index = 0; index < repositories.length; index += GITHUB_REPOSITORY_INSERT_CHUNK_SIZE) {
      await this.db.insert(githubAppRepositories).values(repositories.slice(index, index + GITHUB_REPOSITORY_INSERT_CHUNK_SIZE).map(githubRepositoryToRecord));
    }
  }
}

function userFromRecord(user: typeof users.$inferSelect): ControlPlaneUser {
  return {
    ...user,
    email: user.email ?? undefined,
    avatarUrl: user.avatarUrl ?? undefined
  };
}

function githubConnectionFromRecord(record: typeof githubAppConnections.$inferSelect): GitHubAppConnection {
  return {
    ...record,
    accountAvatarUrl: record.accountAvatarUrl ?? undefined,
    lastSyncedAt: record.lastSyncedAt ?? undefined,
    lastError: record.lastError ?? undefined
  };
}

function githubConnectionToRecord(connection: GitHubAppConnection): typeof githubAppConnections.$inferInsert {
  return {
    ...connection,
    accountAvatarUrl: connection.accountAvatarUrl ?? null,
    lastSyncedAt: connection.lastSyncedAt ?? null,
    lastError: connection.lastError ?? null
  };
}

function githubRepositoryFromRecord(record: typeof githubAppRepositories.$inferSelect): GitHubAppRepository {
  return {
    ...record,
    private: record.private === "true",
    selected: record.selected === "true"
  };
}

function githubRepositoryToRecord(repository: GitHubAppRepository): typeof githubAppRepositories.$inferInsert {
  return {
    ...repository,
    private: String(repository.private),
    selected: String(repository.selected)
  };
}
