// SPDX-License-Identifier: Apache-2.0
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { localHttpOrigin } from "@vynodea/shared";

export interface RuntimeConfig {
  dataDir: string;
  dbPath: string;
  auditLogPath: string;
  runtimeLogPath: string;
  secretsPath: string;
  workspaceRoot: string;
  templatesDir: string;
  defaultImage: string;
  approvalSecretPath: string;
  dashboardToken?: string;
  httpHost: string;
  httpPort: number;
  httpBearerToken?: string;
  allowedOrigins: string[];
  publicUrl: string;
  oauthEnabled: boolean;
  oauthMode: "local" | "central";
  oauthIssuer: string;
  oauthJwksUri: string;
  mcpResource: string;
  oauthBootstrapSecret?: string;
  centralRuntimeId?: string;
  connectorToken?: string;
  workspaceQuotaBytes: number;
  snapshotRetentionCount: number;
  requireRootlessDocker: boolean;
  logLevel: string;
  githubAppId?: string;
  githubAppSlug?: string;
  githubAppPrivateKey?: string;
  githubAppPrivateKeyPath?: string;
  githubApiBaseUrl: string;
  githubWebBaseUrl: string;
  githubInstallationToken?: string;
}

export function loadConfig(): RuntimeConfig {
  const dataDir = process.env.VYNODEA_HOME ?? path.join(os.homedir(), ".vynodea");
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const httpHost = process.env.VYNODEA_HTTP_HOST ?? "127.0.0.1";
  const httpPort = Number(process.env.VYNODEA_HTTP_PORT ?? "3939");
  const publicUrl = (process.env.VYNODEA_PUBLIC_URL ?? localHttpOrigin(httpHost, httpPort)).replace(/\/$/, "");
  const approvalSecretPath = path.join(dataDir, "approval.json");
  return {
    dataDir,
    dbPath: path.join(dataDir, "runtime.sqlite"),
    auditLogPath: path.join(dataDir, "audit.log"),
    runtimeLogPath: path.join(dataDir, "runtime.log"),
    secretsPath: path.join(dataDir, "secrets.json"),
    workspaceRoot: path.join(dataDir, "workspaces"),
    templatesDir: process.env.VYNODEA_TEMPLATES_DIR ?? defaultTemplatesDir(repoRoot),
    defaultImage: process.env.VYNODEA_IMAGE ?? "node:22-bookworm",
    approvalSecretPath,
    dashboardToken: process.env.VYNODEA_DASHBOARD_TOKEN,
    httpHost,
    httpPort,
    httpBearerToken: process.env.VYNODEA_HTTP_TOKEN,
    allowedOrigins: (process.env.VYNODEA_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
    publicUrl,
    oauthEnabled: process.env.VYNODEA_OAUTH_ENABLED === "true",
    oauthMode: (process.env.VYNODEA_OAUTH_MODE === "central" ? "central" : "local"),
    oauthIssuer: process.env.VYNODEA_OAUTH_ISSUER ?? publicUrl,
    oauthJwksUri: process.env.VYNODEA_OAUTH_JWKS_URI ?? `${process.env.VYNODEA_OAUTH_ISSUER ?? publicUrl}/oauth/jwks`,
    mcpResource: process.env.VYNODEA_MCP_RESOURCE ?? `${publicUrl}/mcp`,
    oauthBootstrapSecret: process.env.VYNODEA_OAUTH_BOOTSTRAP_SECRET,
    centralRuntimeId: process.env.VYNODEA_CENTRAL_RUNTIME_ID?.trim() || undefined,
    connectorToken: process.env.VYNODEA_CONNECTOR_TOKEN?.trim() || undefined,
    workspaceQuotaBytes: Number(process.env.VYNODEA_WORKSPACE_QUOTA_BYTES ?? "2147483648"),
    snapshotRetentionCount: Number(process.env.VYNODEA_SNAPSHOT_RETENTION ?? "5"),
    requireRootlessDocker: process.env.VYNODEA_REQUIRE_ROOTLESS_DOCKER === "true",
    logLevel: process.env.VYNODEA_LOG_LEVEL ?? "info",
    githubAppId: process.env.VYNODEA_GITHUB_APP_ID,
    githubAppSlug: process.env.VYNODEA_GITHUB_APP_SLUG,
    githubAppPrivateKey: normalizePrivateKey(process.env.VYNODEA_GITHUB_APP_PRIVATE_KEY),
    githubAppPrivateKeyPath: process.env.VYNODEA_GITHUB_APP_PRIVATE_KEY_PATH,
    githubApiBaseUrl: (process.env.VYNODEA_GITHUB_API_BASE_URL ?? "https://api.github.com").replace(/\/$/, ""),
    githubWebBaseUrl: (process.env.VYNODEA_GITHUB_WEB_BASE_URL ?? "https://github.com").replace(/\/$/, ""),
    githubInstallationToken: process.env.VYNODEA_GITHUB_INSTALLATION_TOKEN
  };
}

function normalizePrivateKey(input: string | undefined): string | undefined {
  if (!input) return undefined;
  let value = input.trim();
  if (!value) return undefined;
  if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1).trim();
  }
  return value
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// The server package carries a copy of the templates; in the repo they are also at the top.
function defaultTemplatesDir(repoRoot: string): string {
  const packaged = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
  return existsSync(packaged) ? packaged : path.join(repoRoot, "templates");
}
