// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ApprovalRiskThreshold } from "@vynodea/shared";
import { normalizeApprovalRiskThreshold } from "./policy/approvalPolicy.js";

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
  approvalSecretPath: string;
  approvalSecret?: string;
  approvalRiskThreshold: ApprovalRiskThreshold;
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
  const dataDir = process.env.VYNODEA_HOME ?? path.join(os.homedir(), ".vynodea");
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const httpHost = process.env.VYNODEA_HTTP_HOST ?? "127.0.0.1";
  const httpPort = Number(process.env.VYNODEA_HTTP_PORT ?? "3939");
  const publicUrl = (process.env.VYNODEA_PUBLIC_URL ?? `http://${httpHost}:${httpPort}`).replace(/\/$/, "");
  const approvalSecretPath = path.join(dataDir, "approval.json");
  const persistedApproval = readPersistedApprovalSettings(approvalSecretPath);
  return {
    dataDir,
    statePath: path.join(dataDir, "state.json"),
    dbPath: path.join(dataDir, "runtime.sqlite"),
    auditLogPath: path.join(dataDir, "audit.log"),
    runtimeLogPath: path.join(dataDir, "runtime.log"),
    secretsPath: path.join(dataDir, "secrets.json"),
    workspaceRoot: path.join(dataDir, "workspaces"),
    templatesDir: process.env.VYNODEA_TEMPLATES_DIR ?? path.join(repoRoot, "templates"),
    defaultImage: process.env.VYNODEA_IMAGE ?? "node:22-bookworm",
    approvalSecretPath,
    approvalSecret: process.env.VYNODEA_APPROVAL_SECRET ?? persistedApproval.secret,
    approvalRiskThreshold: normalizeApprovalRiskThreshold(process.env.VYNODEA_APPROVAL_RISK_THRESHOLD ?? persistedApproval.riskThreshold),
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
    workspaceQuotaBytes: Number(process.env.VYNODEA_WORKSPACE_QUOTA_BYTES ?? "2147483648"),
    snapshotRetentionCount: Number(process.env.VYNODEA_SNAPSHOT_RETENTION ?? "5"),
    strictContainers: process.env.VYNODEA_STRICT_CONTAINERS !== "false",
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

function readPersistedApprovalSettings(filePath: string): { secret?: string; riskThreshold?: ApprovalRiskThreshold } {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!value || typeof value !== "object") return {};
    const settings = value as { secret?: unknown; riskThreshold?: unknown; approvalRiskThreshold?: unknown };
    const secret = typeof settings.secret === "string" && settings.secret.trim() ? settings.secret : undefined;
    const riskThreshold = normalizeApprovalRiskThreshold(settings.riskThreshold ?? settings.approvalRiskThreshold);
    return { secret, riskThreshold };
  } catch {
    return {};
  }
}
