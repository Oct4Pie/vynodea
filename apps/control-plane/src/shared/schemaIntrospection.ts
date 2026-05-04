import { getTableColumns, getTableName } from "drizzle-orm";
import { mcpOAuthAuthorizationCodes, mcpOAuthClients, mcpOAuthRefreshTokens, oauthStates, runtimeRegistrations, sessions, users } from "./schema.js";

type Table =
  | typeof runtimeRegistrations
  | typeof users
  | typeof sessions
  | typeof oauthStates
  | typeof mcpOAuthClients
  | typeof mcpOAuthAuthorizationCodes
  | typeof mcpOAuthRefreshTokens;

export function runtimeRegistrationMigrationSignature(): Array<{ name: string; notNull: boolean; primary: boolean }> {
  return tableColumnSignature(runtimeRegistrations);
}

export function controlPlaneMigrationSignatures(): Record<string, Array<{ name: string; notNull: boolean; primary: boolean }>> {
  return Object.fromEntries([runtimeRegistrations, users, sessions, oauthStates, mcpOAuthClients, mcpOAuthAuthorizationCodes, mcpOAuthRefreshTokens].map((table) => [getTableName(table), tableColumnSignature(table)]));
}

function tableColumnSignature(table: Table): Array<{ name: string; notNull: boolean; primary: boolean }> {
  return Object.values(getTableColumns(table)).map((column) => ({
    name: column.name,
    notNull: column.notNull,
    primary: column.primary
  }));
}
