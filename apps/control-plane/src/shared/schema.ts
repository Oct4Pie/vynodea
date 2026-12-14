// SPDX-License-Identifier: Apache-2.0
import { createInsertSchema, createSelectSchema } from "drizzle-zod";
import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { z } from "zod/v4";

export const runtimeStatusSchema = z.enum(["reserved", "connected", "error", "revoked"]);
export const emailTokenPurposeSchema = z.enum(["password_reset", "email_verification"]);
export const runtimeRegistrationActiveSlugIndexName = "runtime_registrations_slug_active_idx";
export const runtimeRegistrationsUserIndexName = "runtime_registrations_user_idx";
export const runtimeRegistrationsHostnameIndexName = "runtime_registrations_hostname_idx";
export const runtimeConnectorTokensRuntimeIndexName = "runtime_connector_tokens_runtime_idx";
export const usersProviderIndexName = "users_provider_user_idx";
export const sessionsTokenIndexName = "sessions_token_hash_idx";
export const passwordCredentialsEmailIndexName = "password_credentials_email_idx";
export const mcpOAuthClientsClientIndexName = "mcp_oauth_clients_client_idx";
export const mcpOAuthCodesClientIndexName = "mcp_oauth_codes_client_idx";
export const mcpOAuthRefreshTokensClientIndexName = "mcp_oauth_refresh_tokens_client_idx";
export const mcpOAuthRefreshTokensFamilyIndexName = "mcp_oauth_refresh_tokens_family_idx";
export const emailTokensUserIndexName = "email_tokens_user_idx";
export const githubAppConnectionsUserIndexName = "github_app_connections_user_idx";
export const githubAppConnectionsInstallationIndexName = "github_app_connections_installation_idx";
export const githubAppRepositoriesUserIndexName = "github_app_repositories_user_idx";
export const githubAppRepositoriesConnectionIndexName = "github_app_repositories_connection_idx";
export const githubAppRepositoriesConnectionFullNameIndexName = "github_app_repositories_connection_full_name_idx";
export const runtimeUsageDailyIndexName = "runtime_usage_daily_runtime_day_idx";
export const adminAuditLogCreatedIndexName = "admin_audit_log_created_idx";

export const runtimeRegistrations = sqliteTable(
  "runtime_registrations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    slug: text("slug").notNull(),
    hostname: text("hostname").notNull(),
    publicUrl: text("public_url").notNull(),
    targetUrl: text("target_url"),
    targetUpdatedAt: text("target_updated_at"),
    localService: text("local_service").notNull(),
    status: text("status").$type<z.infer<typeof runtimeStatusSchema>>().notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    lastError: text("last_error")
  },
  (table) => [
    uniqueIndex(runtimeRegistrationActiveSlugIndexName).on(table.slug).where(sql`${table.status} != 'revoked'`),
    // Every MCP request looks its runtime up by one of these.
    index(runtimeRegistrationsUserIndexName).on(table.userId),
    index(runtimeRegistrationsHostnameIndexName).on(table.hostname)
  ]
);

export const runtimeConnectorTokens = sqliteTable(
  "runtime_connector_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    runtimeId: text("runtime_id").notNull(),
    createdAt: text("created_at").notNull(),
    lastUsedAt: text("last_used_at"),
    revokedAt: text("revoked_at")
  },
  (table) => [index(runtimeConnectorTokensRuntimeIndexName).on(table.runtimeId)]
);

// One-time codes for linking a computer to a runtime. Only a hash is kept.
export const setupCodes = sqliteTable("setup_codes", {
  codeHash: text("code_hash").primaryKey(),
  userId: text("user_id").notNull(),
  runtimeId: text("runtime_id").notNull(),
  challenge: text("challenge"),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at").notNull()
});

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
    updatedAt: text("updated_at").notNull(),
    termsAcceptedAt: text("terms_accepted_at"),
    termsVersion: text("terms_version"),
    suspendedAt: text("suspended_at"),
    suspensionReason: text("suspension_reason")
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
    updatedAt: text("updated_at").notNull(),
    emailVerifiedAt: text("email_verified_at")
  },
  (table) => [uniqueIndex(passwordCredentialsEmailIndexName).on(table.email)]
);

export const emailTokens = sqliteTable(
  "email_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    userId: text("user_id").notNull(),
    purpose: text("purpose").$type<z.infer<typeof emailTokenPurposeSchema>>().notNull(),
    email: text("email").notNull(),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at").notNull(),
    usedAt: text("used_at")
  },
  (table) => [index(emailTokensUserIndexName).on(table.userId, table.purpose)]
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
    revokedAt: text("revoked_at"),
    familyId: text("family_id").notNull()
  },
  (table) => [
    uniqueIndex(mcpOAuthRefreshTokensClientIndexName).on(table.clientId, table.tokenHash),
    index(mcpOAuthRefreshTokensFamilyIndexName).on(table.familyId)
  ]
);

export const githubAppConnections = sqliteTable(
  "github_app_connections",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    mode: text("mode").$type<"vynodea" | "custom">().notNull(),
    appId: text("app_id").notNull(),
    appSlug: text("app_slug").notNull(),
    installationId: text("installation_id").notNull(),
    accountLogin: text("account_login").notNull(),
    accountType: text("account_type").notNull(),
    accountAvatarUrl: text("account_avatar_url"),
    repositorySelection: text("repository_selection").notNull(),
    permissionsJson: text("permissions_json").notNull(),
    status: text("status").$type<"active" | "suspended" | "deleted" | "error">().notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    lastSyncedAt: text("last_synced_at"),
    lastError: text("last_error")
  },
  (table) => [
    index(githubAppConnectionsUserIndexName).on(table.userId),
    uniqueIndex(githubAppConnectionsInstallationIndexName).on(table.userId, table.mode, table.installationId)
  ]
);

export const githubAppRepositories = sqliteTable(
  "github_app_repositories",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    connectionId: text("connection_id").notNull(),
    installationId: text("installation_id").notNull(),
    owner: text("owner").notNull(),
    repo: text("repo").notNull(),
    fullName: text("full_name").notNull(),
    cloneUrl: text("clone_url").notNull(),
    htmlUrl: text("html_url").notNull(),
    defaultBranch: text("default_branch").notNull(),
    private: text("private").notNull(),
    permissionsJson: text("permissions_json").notNull(),
    selected: text("selected").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull()
  },
  (table) => [
    index(githubAppRepositoriesUserIndexName).on(table.userId),
    index(githubAppRepositoriesConnectionIndexName).on(table.connectionId),
    uniqueIndex(githubAppRepositoriesConnectionFullNameIndexName).on(table.connectionId, table.fullName)
  ]
);

export const serviceSettings = sqliteTable("service_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: text("updated_at").notNull()
});

export const runtimeUsageDaily = sqliteTable(
  "runtime_usage_daily",
  {
    runtimeId: text("runtime_id").notNull(),
    day: text("day").notNull(),
    requests: integer("requests").notNull().default(0),
    toolCalls: integer("tool_calls").notNull().default(0)
  },
  (table) => [uniqueIndex(runtimeUsageDailyIndexName).on(table.runtimeId, table.day)]
);

export const adminAuditLog = sqliteTable(
  "admin_audit_log",
  {
    id: text("id").primaryKey(),
    createdAt: text("created_at").notNull(),
    adminEmail: text("admin_email").notNull(),
    action: text("action").notNull(),
    target: text("target").notNull(),
    reason: text("reason")
  },
  (table) => [index(adminAuditLogCreatedIndexName).on(table.createdAt)]
);

export const runtimeRegistrationRecordSchema = createSelectSchema(runtimeRegistrations, {
  status: runtimeStatusSchema
});

export const newRuntimeRegistrationRecordSchema = createInsertSchema(runtimeRegistrations, {
  status: runtimeStatusSchema
});
export const runtimeConnectorTokenRecordSchema = createSelectSchema(runtimeConnectorTokens);
export const newRuntimeConnectorTokenRecordSchema = createInsertSchema(runtimeConnectorTokens);

export type RuntimeRegistrationRecord = typeof runtimeRegistrations.$inferSelect;
export type NewRuntimeRegistrationRecord = typeof runtimeRegistrations.$inferInsert;
export type RuntimeConnectorTokenRecord = typeof runtimeConnectorTokens.$inferSelect;
export type SetupCodeRecord = typeof setupCodes.$inferSelect;
export type NewRuntimeConnectorTokenRecord = typeof runtimeConnectorTokens.$inferInsert;
export type UserRecord = typeof users.$inferSelect;
export type NewUserRecord = typeof users.$inferInsert;
export type SessionRecord = typeof sessions.$inferSelect;
export type NewSessionRecord = typeof sessions.$inferInsert;
export type OAuthStateRecord = typeof oauthStates.$inferSelect;
export type NewOAuthStateRecord = typeof oauthStates.$inferInsert;
export type PasswordCredentialRecord = typeof passwordCredentials.$inferSelect;
export type NewPasswordCredentialRecord = typeof passwordCredentials.$inferInsert;
export type EmailTokenRecord = typeof emailTokens.$inferSelect;
export type McpOAuthClientRecord = typeof mcpOAuthClients.$inferSelect;
export type NewMcpOAuthClientRecord = typeof mcpOAuthClients.$inferInsert;
export type McpOAuthAuthorizationCodeRecord = typeof mcpOAuthAuthorizationCodes.$inferSelect;
export type NewMcpOAuthAuthorizationCodeRecord = typeof mcpOAuthAuthorizationCodes.$inferInsert;
export type McpOAuthRefreshTokenRecord = typeof mcpOAuthRefreshTokens.$inferSelect;
export type NewMcpOAuthRefreshTokenRecord = typeof mcpOAuthRefreshTokens.$inferInsert;
export type GitHubAppConnectionRecord = typeof githubAppConnections.$inferSelect;
export type NewGitHubAppConnectionRecord = typeof githubAppConnections.$inferInsert;
export type GitHubAppRepositoryRecord = typeof githubAppRepositories.$inferSelect;
export type NewGitHubAppRepositoryRecord = typeof githubAppRepositories.$inferInsert;
export type AdminAuditLogRecord = typeof adminAuditLog.$inferSelect;
