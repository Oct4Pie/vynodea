// SPDX-License-Identifier: Apache-2.0
import { getTableColumns, getTableName } from "drizzle-orm";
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
  users
} from "./schema.js";

type Table =
  | typeof runtimeRegistrations
  | typeof runtimeConnectorTokens
  | typeof users
  | typeof sessions
  | typeof passwordCredentials
  | typeof emailTokens
  | typeof oauthStates
  | typeof mcpOAuthClients
  | typeof mcpOAuthAuthorizationCodes
  | typeof mcpOAuthRefreshTokens
  | typeof githubAppConnections
  | typeof githubAppRepositories
  | typeof serviceSettings
  | typeof runtimeUsageDaily
  | typeof adminAuditLog;

export function runtimeRegistrationMigrationSignature(): Array<{ name: string; notNull: boolean; primary: boolean }> {
  return tableColumnSignature(runtimeRegistrations);
}

export function controlPlaneMigrationSignatures(): Record<string, Array<{ name: string; notNull: boolean; primary: boolean }>> {
  return Object.fromEntries(
    [
      runtimeRegistrations,
      runtimeConnectorTokens,
      users,
      sessions,
      passwordCredentials,
      emailTokens,
      oauthStates,
      mcpOAuthClients,
      mcpOAuthAuthorizationCodes,
      mcpOAuthRefreshTokens,
      githubAppConnections,
      githubAppRepositories,
      serviceSettings,
      runtimeUsageDaily,
      adminAuditLog
    ].map((table) => [getTableName(table), tableColumnSignature(table)])
  );
}

function tableColumnSignature(table: Table): Array<{ name: string; notNull: boolean; primary: boolean }> {
  return Object.values(getTableColumns(table)).map((column) => ({
    name: column.name,
    notNull: column.notNull,
    primary: column.primary
  }));
}
