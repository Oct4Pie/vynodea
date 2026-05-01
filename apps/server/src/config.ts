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
  oauthIssuer: string;
  mcpResource: string;
  oauthBootstrapSecret?: string;
  workspaceQuotaBytes: number;
  snapshotRetentionCount: number;
  strictContainers: boolean;
  requireRootlessDocker: boolean;
  logLevel: string;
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
    oauthIssuer: process.env.DEVRUNTIME_OAUTH_ISSUER ?? publicUrl,
    mcpResource: process.env.DEVRUNTIME_MCP_RESOURCE ?? `${publicUrl}/mcp`,
    oauthBootstrapSecret: process.env.DEVRUNTIME_OAUTH_BOOTSTRAP_SECRET,
    workspaceQuotaBytes: Number(process.env.DEVRUNTIME_WORKSPACE_QUOTA_BYTES ?? "2147483648"),
    snapshotRetentionCount: Number(process.env.DEVRUNTIME_SNAPSHOT_RETENTION ?? "5"),
    strictContainers: process.env.DEVRUNTIME_STRICT_CONTAINERS !== "false",
    requireRootlessDocker: process.env.DEVRUNTIME_REQUIRE_ROOTLESS_DOCKER === "true",
    logLevel: process.env.DEVRUNTIME_LOG_LEVEL ?? "info"
  };
}
