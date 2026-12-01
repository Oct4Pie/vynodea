// SPDX-License-Identifier: Apache-2.0
import { getTableColumns, getTableName } from "drizzle-orm";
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
  | typeof githubAppRepositories;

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
      githubAppRepositories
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
