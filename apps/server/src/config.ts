import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface RuntimeConfig {
  dataDir: string;
  statePath: string;
  dbPath: string;
  auditLogPath: string;
  runtimeLogPath: string;
  secretsPath: string;
  workspaceRoot: string;
  templatesDir: string;
  defaultImage: string;
  approvalSecret?: string;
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
  workspaceQuotaBytes: number;
  snapshotRetentionCount: number;
  strictContainers: boolean;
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
  const dataDir = process.env.DEVRUNTIME_HOME ?? path.join(os.homedir(), ".devruntime");
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const httpHost = process.env.DEVRUNTIME_HTTP_HOST ?? "127.0.0.1";
  const httpPort = Number(process.env.DEVRUNTIME_HTTP_PORT ?? "3939");
  const publicUrl = (process.env.DEVRUNTIME_PUBLIC_URL ?? `http://${httpHost}:${httpPort}`).replace(/\/$/, "");
  return {
    dataDir,
    statePath: path.join(dataDir, "state.json"),
    dbPath: path.join(dataDir, "runtime.sqlite"),
    auditLogPath: path.join(dataDir, "audit.log"),
    runtimeLogPath: path.join(dataDir, "runtime.log"),
    secretsPath: path.join(dataDir, "secrets.json"),
    workspaceRoot: path.join(dataDir, "workspaces"),
    templatesDir: process.env.DEVRUNTIME_TEMPLATES_DIR ?? path.join(repoRoot, "templates"),
    defaultImage: process.env.DEVRUNTIME_IMAGE ?? "node:22-bookworm",
    approvalSecret: process.env.DEVRUNTIME_APPROVAL_SECRET,
    dashboardToken: process.env.DEVRUNTIME_DASHBOARD_TOKEN,
    httpHost,
    httpPort,
    httpBearerToken: process.env.DEVRUNTIME_HTTP_TOKEN,
    allowedOrigins: (process.env.DEVRUNTIME_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
    publicUrl,
    oauthEnabled: process.env.DEVRUNTIME_OAUTH_ENABLED === "true",
    oauthMode: (process.env.DEVRUNTIME_OAUTH_MODE === "central" ? "central" : "local"),
    oauthIssuer: process.env.DEVRUNTIME_OAUTH_ISSUER ?? publicUrl,
    oauthJwksUri: process.env.DEVRUNTIME_OAUTH_JWKS_URI ?? `${process.env.DEVRUNTIME_OAUTH_ISSUER ?? publicUrl}/oauth/jwks`,
    mcpResource: process.env.DEVRUNTIME_MCP_RESOURCE ?? `${publicUrl}/mcp`,
    oauthBootstrapSecret: process.env.DEVRUNTIME_OAUTH_BOOTSTRAP_SECRET,
    workspaceQuotaBytes: Number(process.env.DEVRUNTIME_WORKSPACE_QUOTA_BYTES ?? "2147483648"),
    snapshotRetentionCount: Number(process.env.DEVRUNTIME_SNAPSHOT_RETENTION ?? "5"),
    strictContainers: process.env.DEVRUNTIME_STRICT_CONTAINERS !== "false",
    requireRootlessDocker: process.env.DEVRUNTIME_REQUIRE_ROOTLESS_DOCKER === "true",
    logLevel: process.env.DEVRUNTIME_LOG_LEVEL ?? "info",
    githubAppId: process.env.DEVRUNTIME_GITHUB_APP_ID,
    githubAppSlug: process.env.DEVRUNTIME_GITHUB_APP_SLUG,
    githubAppPrivateKey: normalizePrivateKey(process.env.DEVRUNTIME_GITHUB_APP_PRIVATE_KEY),
    githubAppPrivateKeyPath: process.env.DEVRUNTIME_GITHUB_APP_PRIVATE_KEY_PATH,
    githubApiBaseUrl: (process.env.DEVRUNTIME_GITHUB_API_BASE_URL ?? "https://api.github.com").replace(/\/$/, ""),
    githubWebBaseUrl: (process.env.DEVRUNTIME_GITHUB_WEB_BASE_URL ?? "https://github.com").replace(/\/$/, ""),
    githubInstallationToken: process.env.DEVRUNTIME_GITHUB_INSTALLATION_TOKEN
  };
}

function normalizePrivateKey(input: string | undefined): string | undefined {
  if (!input) return undefined;
  return input.includes("\\n") ? input.replaceAll("\\n", "\n") : input;
}
