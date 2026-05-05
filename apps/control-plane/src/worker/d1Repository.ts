import { and, desc, eq, gt, ne, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { AuthRepository, McpOAuthRepository, OAuthUserInput, RuntimeRepository } from "../shared/repository.js";
import { mcpOAuthAuthorizationCodes, mcpOAuthClients, mcpOAuthRefreshTokens, oauthStates, passwordCredentials, runtimeRegistrations, sessions, users } from "../shared/schema.js";
import { runtimeFromRecord, runtimeToRecord } from "../shared/runtimeMapper.js";
import type { AuthenticatedSession, ControlPlaneSession, ControlPlaneUser, McpOAuthAuthorizationCode, McpOAuthClient, McpOAuthRefreshToken, OAuthState, PasswordCredential, RuntimeRegistration } from "../shared/types.js";
import { publicUser } from "../shared/auth.js";

export class D1RuntimeRepository implements RuntimeRepository, AuthRepository, McpOAuthRepository {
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

  async createMcpOAuthClient(input: McpOAuthClient): Promise<void> {
    await this.db.insert(mcpOAuthClients).values(input);
  }

  async findMcpOAuthClient(clientId: string): Promise<McpOAuthClient | undefined> {
    const [row] = await this.db.select().from(mcpOAuthClients).where(eq(mcpOAuthClients.clientId, clientId)).limit(1);
    return row;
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

  async findMcpOAuthRefreshToken(tokenHash: string, now: string): Promise<McpOAuthRefreshToken | undefined> {
    const [row] = await this.db
      .select()
      .from(mcpOAuthRefreshTokens)
      .where(and(eq(mcpOAuthRefreshTokens.tokenHash, tokenHash), gt(mcpOAuthRefreshTokens.expiresAt, now)))
      .limit(1);
    return row && !row.revokedAt ? row : undefined;
  }

  async revokeMcpOAuthRefreshToken(tokenHash: string, now: string): Promise<void> {
    await this.db.update(mcpOAuthRefreshTokens).set({ revokedAt: now }).where(eq(mcpOAuthRefreshTokens.tokenHash, tokenHash));
  }
}

function userFromRecord(user: typeof users.$inferSelect): ControlPlaneUser {
  return {
    ...user,
    email: user.email ?? undefined,
    avatarUrl: user.avatarUrl ?? undefined
  };
}
