import { createInsertSchema, createSelectSchema } from "drizzle-zod";
import { sql } from "drizzle-orm";
import { sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { z } from "zod/v4";

export const runtimeStatusSchema = z.enum(["reserved", "connected", "error", "revoked"]);
export const runtimeRegistrationActiveSlugIndexName = "runtime_registrations_slug_active_idx";
export const usersProviderIndexName = "users_provider_user_idx";
export const sessionsTokenIndexName = "sessions_token_hash_idx";
export const passwordCredentialsEmailIndexName = "password_credentials_email_idx";
export const mcpOAuthClientsClientIndexName = "mcp_oauth_clients_client_idx";
export const mcpOAuthCodesClientIndexName = "mcp_oauth_codes_client_idx";
export const mcpOAuthRefreshTokensClientIndexName = "mcp_oauth_refresh_tokens_client_idx";

export const runtimeRegistrations = sqliteTable(
  "runtime_registrations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    slug: text("slug").notNull(),
    hostname: text("hostname").notNull(),
    publicUrl: text("public_url").notNull(),
    connectorTokenHash: text("connector_token_hash").notNull(),
    targetUrl: text("target_url"),
    targetUpdatedAt: text("target_updated_at"),
    localService: text("local_service").notNull(),
    status: text("status").$type<z.infer<typeof runtimeStatusSchema>>().notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    lastError: text("last_error")
  },
  (table) => [uniqueIndex(runtimeRegistrationActiveSlugIndexName).on(table.slug).where(sql`${table.status} != 'revoked'`)]
);

export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    provider: text("provider").notNull(),
    providerUserId: text("provider_user_id").notNull(),
    email: text("email"),
    name: text("name").notNull(),
    avatarUrl: text("avatar_url"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  (table) => [uniqueIndex(usersProviderIndexName).on(table.provider, table.providerUserId)]
);

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    tokenHash: text("token_hash").notNull(),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull()
  },
  (table) => [uniqueIndex(sessionsTokenIndexName).on(table.tokenHash)]
);

export const passwordCredentials = sqliteTable(
  "password_credentials",
  {
    userId: text("user_id").primaryKey(),
    email: text("email").notNull(),
    passwordHash: text("password_hash").notNull(),
    failedAttempts: text("failed_attempts").notNull(),
    lockedUntil: text("locked_until"),
    passwordChangedAt: text("password_changed_at").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  (table) => [uniqueIndex(passwordCredentialsEmailIndexName).on(table.email)]
);

export const oauthStates = sqliteTable("oauth_states", {
  state: text("state").primaryKey(),
  provider: text("provider").notNull(),
  returnTo: text("return_to").notNull(),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at").notNull()
});

export const mcpOAuthClients = sqliteTable(
  "mcp_oauth_clients",
  {
    id: text("id").primaryKey(),
    clientId: text("client_id").notNull(),
    clientName: text("client_name").notNull(),
    redirectUrisJson: text("redirect_uris_json").notNull(),
    createdAt: text("created_at").notNull()
  },
  (table) => [uniqueIndex(mcpOAuthClientsClientIndexName).on(table.clientId)]
);

export const mcpOAuthAuthorizationCodes = sqliteTable(
  "mcp_oauth_authorization_codes",
  {
    codeHash: text("code_hash").primaryKey(),
    clientId: text("client_id").notNull(),
    userId: text("user_id").notNull(),
    runtimeId: text("runtime_id").notNull(),
    resource: text("resource").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    scope: text("scope").notNull(),
    codeChallenge: text("code_challenge").notNull(),
    codeChallengeMethod: text("code_challenge_method").notNull(),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at").notNull()
  },
  (table) => [uniqueIndex(mcpOAuthCodesClientIndexName).on(table.clientId, table.codeHash)]
);

export const mcpOAuthRefreshTokens = sqliteTable(
  "mcp_oauth_refresh_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    clientId: text("client_id").notNull(),
    userId: text("user_id").notNull(),
    runtimeId: text("runtime_id").notNull(),
    resource: text("resource").notNull(),
    scope: text("scope").notNull(),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at").notNull(),
    revokedAt: text("revoked_at")
  },
  (table) => [uniqueIndex(mcpOAuthRefreshTokensClientIndexName).on(table.clientId, table.tokenHash)]
);

export const runtimeRegistrationRecordSchema = createSelectSchema(runtimeRegistrations, {
  status: runtimeStatusSchema
});

export const newRuntimeRegistrationRecordSchema = createInsertSchema(runtimeRegistrations, {
  status: runtimeStatusSchema
});

export type RuntimeRegistrationRecord = typeof runtimeRegistrations.$inferSelect;
export type NewRuntimeRegistrationRecord = typeof runtimeRegistrations.$inferInsert;
export type UserRecord = typeof users.$inferSelect;
export type NewUserRecord = typeof users.$inferInsert;
export type SessionRecord = typeof sessions.$inferSelect;
export type NewSessionRecord = typeof sessions.$inferInsert;
export type OAuthStateRecord = typeof oauthStates.$inferSelect;
export type NewOAuthStateRecord = typeof oauthStates.$inferInsert;
export type PasswordCredentialRecord = typeof passwordCredentials.$inferSelect;
export type NewPasswordCredentialRecord = typeof passwordCredentials.$inferInsert;
export type McpOAuthClientRecord = typeof mcpOAuthClients.$inferSelect;
export type NewMcpOAuthClientRecord = typeof mcpOAuthClients.$inferInsert;
export type McpOAuthAuthorizationCodeRecord = typeof mcpOAuthAuthorizationCodes.$inferSelect;
export type NewMcpOAuthAuthorizationCodeRecord = typeof mcpOAuthAuthorizationCodes.$inferInsert;
export type McpOAuthRefreshTokenRecord = typeof mcpOAuthRefreshTokens.$inferSelect;
export type NewMcpOAuthRefreshTokenRecord = typeof mcpOAuthRefreshTokens.$inferInsert;
