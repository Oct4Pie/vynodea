// SPDX-License-Identifier: Apache-2.0
import { and, count, desc, eq, gt, gte, isNull, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { settingsFromRows, settingsToRows } from "../shared/admin.js";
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
import {
  adminAuditLog,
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
  runtimeUsageDaily,
  serviceSettings,
  sessions,
  setupCodes,
  users
} from "../shared/schema.js";
import { runtimeFromRecord, runtimeToRecord } from "../shared/runtimeMapper.js";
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
import { publicUser } from "../shared/auth.js";

const GITHUB_REPOSITORY_INSERT_CHUNK_SIZE = 5;

export class D1RuntimeRepository implements RuntimeRepository, AuthRepository, McpOAuthRepository, GitHubConnectionRepository, AdminRepository {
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

  async refreshConnector(runtimeId: string, targetUrl: string, now: string): Promise<boolean> {
    // Touch only unindexed timestamps and never restore a superseded route.
    const result = await this.db.update(runtimeRegistrations)
      .set({ targetUpdatedAt: now, updatedAt: now })
      .where(and(eq(runtimeRegistrations.id, runtimeId), eq(runtimeRegistrations.targetUrl, targetUrl), eq(runtimeRegistrations.status, "connected")));
    return result.meta.changes === 1;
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
    await this.db.batch([
      this.db.update(runtimeConnectorTokens).set({ revokedAt: now }).where(eq(runtimeConnectorTokens.runtimeId, runtimeId)),
      this.db.delete(setupCodes).where(eq(setupCodes.runtimeId, runtimeId))
    ]);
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
      updatedAt: now,
      termsAcceptedAt: null,
      termsVersion: null,
      suspendedAt: null,
      suspensionReason: null
    };
    await this.db.insert(users).values(user);
    return userFromRecord(user);
  }

  async findUserById(userId: string): Promise<ControlPlaneUser | undefined> {
    const [user] = await this.db.select().from(users).where(eq(users.id, userId)).limit(1);
    return user ? userFromRecord(user) : undefined;
  }

  async findUserByProvider(provider: string, providerUserId: string): Promise<ControlPlaneUser | undefined> {
    const [user] = await this.db
      .select()
      .from(users)
      .where(and(eq(users.provider, provider), eq(users.providerUserId, providerUserId)))
      .limit(1);
    return user ? userFromRecord(user) : undefined;
  }

  async recordTermsAcceptance(userId: string, version: string, now: string): Promise<void> {
    await this.db.update(users).set({ termsAcceptedAt: now, termsVersion: version, updatedAt: now }).where(eq(users.id, userId));
  }

  async createSession(input: ControlPlaneSession): Promise<void> {
    await this.db.insert(sessions).values(input);
  }

  async findSessionByTokenHash(tokenHash: string, now: string): Promise<AuthenticatedSession | undefined> {
    const [session] = await this.db.select().from(sessions).where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, now))).limit(1);
    if (!session) return undefined;
    const [user] = await this.db.select().from(users).where(eq(users.id, session.userId)).limit(1);
    if (!user || user.suspendedAt) return undefined;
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

  async createSetupCode(input: SetupCode): Promise<void> {
    await this.db.insert(setupCodes).values(input);
  }

  async consumeSetupCode(codeHash: string, now: string): Promise<SetupCode | undefined> {
    const [row] = await this.db.delete(setupCodes).where(eq(setupCodes.codeHash, codeHash)).returning();
    return row && row.expiresAt > now ? row : undefined;
  }

  async pruneSetupCodes(now: string): Promise<number> {
    const result = await this.db.delete(setupCodes).where(lte(setupCodes.expiresAt, now));
    return result.meta.changes;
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
    // One statement, so two requests with the same code can't both get it.
    const [row] = await this.db.delete(mcpOAuthAuthorizationCodes).where(eq(mcpOAuthAuthorizationCodes.codeHash, codeHash)).returning();
    return row && row.expiresAt > now ? row : undefined;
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

  async getServiceSettings(): Promise<ServiceSettings> {
    return settingsFromRows(await this.db.select().from(serviceSettings));
  }

  async setServiceSettings(settings: ServiceSettings, now: string): Promise<void> {
    for (const row of settingsToRows(settings)) {
      await this.db
        .insert(serviceSettings)
        .values({ ...row, updatedAt: now })
        .onConflictDoUpdate({ target: serviceSettings.key, set: { value: row.value, updatedAt: now } });
    }
  }

  // The account sum and increment are one SQLite statement. Even simultaneous
  // requests on different machines compete for the same last call of the day.
  async reserveToolCall(runtime: RuntimeRegistration, day: string, limit: number): Promise<boolean> {
    const result = await this.db.run(sql`
      insert into runtime_usage_daily (runtime_id, day, requests, tool_calls)
      select ${runtime.id}, ${day}, 1, 1
      where (
        select coalesce(sum(tool_calls), 0) from runtime_usage_daily
        where day = ${day} and runtime_id in (
          select id from runtime_registrations where user_id = ${runtime.userId}
        )
      ) < ${limit}
      on conflict (runtime_id, day) do update set
        requests = requests + 1, tool_calls = tool_calls + 1
    `);
    return result.meta.changes === 1;
  }

  async incrementRuntimeUsage(runtimeId: string, day: string): Promise<void> {
    await this.db
      .insert(runtimeUsageDaily)
      .values({ runtimeId, day, requests: 1 })
      .onConflictDoUpdate({ target: [runtimeUsageDaily.runtimeId, runtimeUsageDaily.day], set: { requests: sql`${runtimeUsageDaily.requests} + 1` } });
  }

  async pruneRuntimeUsage(beforeDay: string): Promise<number> {
    const result = await this.db.delete(runtimeUsageDaily).where(lt(runtimeUsageDaily.day, beforeDay));
    return result.meta.changes;
  }

  async adminCounts(input: UsageWindow & { connectedSince: string }): Promise<AdminCounts> {
    const active = ne(runtimeRegistrations.status, "revoked");
    const [[userCount], [runtimeCount], [connectedCount], [today], [week]] = await Promise.all([
      this.db.select({ n: count() }).from(users),
      this.db.select({ n: count() }).from(runtimeRegistrations).where(active),
      this.db
        .select({ n: count() })
        .from(runtimeRegistrations)
        .where(and(eq(runtimeRegistrations.status, "connected"), gte(runtimeRegistrations.targetUpdatedAt, input.connectedSince))),
      this.db.select({ n: requestSum() }).from(runtimeUsageDaily).where(eq(runtimeUsageDaily.day, input.today)),
      this.db.select({ n: requestSum() }).from(runtimeUsageDaily).where(gte(runtimeUsageDaily.day, input.weekStart))
    ]);
    return {
      users: userCount.n,
      runtimes: runtimeCount.n,
      connectedRuntimes: connectedCount.n,
      requestsToday: today.n,
      requestsWeek: week.n
    };
  }

  async listUsersForAdmin(input: AdminListInput): Promise<{ items: AdminUser[]; total: number }> {
    const filter = input.search ? or(contains(users.email, input.search), contains(users.name, input.search)) : undefined;
    const [{ total }] = await this.db.select({ total: count() }).from(users).where(filter);
    const rows = await this.db
      .select({
        user: users,
        credentialUserId: passwordCredentials.userId,
        emailVerifiedAt: passwordCredentials.emailVerifiedAt,
        runtimes: sql<number>`(select count(*) from ${runtimeRegistrations} where ${runtimeRegistrations.userId} = ${users.id} and ${runtimeRegistrations.status} != 'revoked')`.mapWith(Number),
        lastActiveAt: sql<string | null>`(select max(${sessions.lastSeenAt}) from ${sessions} where ${sessions.userId} = ${users.id})`
      })
      .from(users)
      .leftJoin(passwordCredentials, eq(passwordCredentials.userId, users.id))
      .where(filter)
      .orderBy(desc(users.createdAt))
      .limit(input.limit)
      .offset(input.offset);
    const items = rows.map((row) => ({
      id: row.user.id,
      email: row.user.email ?? undefined,
      name: row.user.name,
      createdAt: row.user.createdAt,
      emailVerified: row.credentialUserId ? Boolean(row.emailVerifiedAt) : Boolean(row.user.email),
      termsAcceptedAt: row.user.termsAcceptedAt ?? undefined,
      runtimes: row.runtimes,
      lastActiveAt: row.lastActiveAt ?? undefined,
      suspendedAt: row.user.suspendedAt ?? undefined,
      suspensionReason: row.user.suspensionReason ?? undefined
    }));
    return { items, total };
  }

  async listRuntimesForAdmin(input: AdminListInput & UsageWindow): Promise<{ items: AdminRuntime[]; total: number }> {
    const filter = and(
      ne(runtimeRegistrations.status, "revoked"),
      input.search ? or(contains(runtimeRegistrations.slug, input.search), contains(users.email, input.search)) : undefined
    );
    const [{ total }] = await this.db
      .select({ total: count() })
      .from(runtimeRegistrations)
      .leftJoin(users, eq(users.id, runtimeRegistrations.userId))
      .where(filter);
    const usage = (from: SQL) =>
      sql<number>`(select coalesce(sum(${runtimeUsageDaily.requests}), 0) from ${runtimeUsageDaily} where ${runtimeUsageDaily.runtimeId} = ${runtimeRegistrations.id} and ${from})`.mapWith(Number);
    const rows = await this.db
      .select({
        runtime: runtimeRegistrations,
        ownerEmail: users.email,
        requestsToday: usage(sql`${runtimeUsageDaily.day} = ${input.today}`),
        requestsWeek: usage(sql`${runtimeUsageDaily.day} >= ${input.weekStart}`)
      })
      .from(runtimeRegistrations)
      .leftJoin(users, eq(users.id, runtimeRegistrations.userId))
      .where(filter)
      .orderBy(desc(runtimeRegistrations.createdAt))
      .limit(input.limit)
      .offset(input.offset);
    const items = rows.map((row) => {
      const runtime = withLiveness(runtimeFromRecord(row.runtime));
      return {
        id: runtime.id,
        slug: runtime.slug,
        publicUrl: runtime.publicUrl,
        userId: runtime.userId,
        ownerEmail: row.ownerEmail ?? undefined,
        status: runtime.status,
        lastSeenAt: runtime.targetUpdatedAt,
        createdAt: runtime.createdAt,
        requestsToday: row.requestsToday,
        requestsWeek: row.requestsWeek
      };
    });
    return { items, total };
  }

  async findRuntimeById(runtimeId: string): Promise<RuntimeRegistration | undefined> {
    const [row] = await this.db.select().from(runtimeRegistrations).where(eq(runtimeRegistrations.id, runtimeId)).limit(1);
    return row ? runtimeFromRecord(row) : undefined;
  }

  async updateUserSuspension(userId: string, suspension: { suspendedAt: string; reason: string } | undefined, now: string): Promise<void> {
    await this.db
      .update(users)
      .set({ suspendedAt: suspension?.suspendedAt ?? null, suspensionReason: suspension?.reason ?? null, updatedAt: now })
      .where(eq(users.id, userId));
  }

  async createAdminAuditEntry(entry: AdminAuditEntry): Promise<void> {
    await this.db.insert(adminAuditLog).values({ ...entry, reason: entry.reason ?? null });
  }

  async listAdminAuditEntries(limit: number): Promise<AdminAuditEntry[]> {
    const rows = await this.db.select().from(adminAuditLog).orderBy(desc(adminAuditLog.createdAt)).limit(limit);
    return rows.map((row) => ({ ...row, reason: row.reason ?? undefined }));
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
    avatarUrl: user.avatarUrl ?? undefined,
    termsAcceptedAt: user.termsAcceptedAt ?? undefined,
    termsVersion: user.termsVersion ?? undefined,
    suspendedAt: user.suspendedAt ?? undefined,
    suspensionReason: user.suspensionReason ?? undefined
  };
}

function requestSum() {
  return sql<number>`coalesce(sum(${runtimeUsageDaily.requests}), 0)`.mapWith(Number);
}

// Callers pass a lowercased search term; instr avoids LIKE wildcard escaping.
function contains(column: typeof users.email | typeof users.name | typeof runtimeRegistrations.slug, search: string): SQL {
  return sql`instr(lower(coalesce(${column}, '')), ${search}) > 0`;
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
