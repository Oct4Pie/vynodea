// SPDX-License-Identifier: Apache-2.0
// SSOT: types that match the API responses. The API uses permissive Zod schemas
// so extra fields pass through, but these are the fields the UI depends on.

export interface RuntimeSummary {
  status: string;
  version: string;
  workspaceCount: number;
  processCount: number;
  serviceCount: number;
  dockerAvailable: boolean;
  approvalCount: number;
  setupCacheCount: number;
  clientUrls: ClientUrls;
  cloud?: CloudProfile;
}

export interface ClientUrls {
  local: string;
  remote: string | null;
  mcpLocal: string;
  mcpRemote: string | null;
}

export interface CloudProfile {
  configured: boolean;
  profileName?: string;
  publicUrl?: string;
  controlUrl?: string;
  githubConfigured?: boolean;
  githubAppUrl?: string;
  githubInstallUrl?: string;
}

export interface Workspace {
  id: string;
  name: string;
  projectId: string;
  slug: string;
  status: string;
  rootPath?: string;
  runtimeProvider?: string;
  runtimeImage?: string;
  networkPolicy?: string;
  runtimeEnv?: Record<string, string>;
  sourceType?: string;
  sourceRepo?: string;
  sourceBranch?: string;
  templateId?: string;
  createdAt: string;
  lastUsedAt?: string;
  [key: string]: unknown;
}

export interface WorkspaceDetail extends Workspace {
  setupScript?: string;
  setupEnabled?: boolean;
  setupCacheEnabled?: boolean;
  maintenanceScript?: string;
  maintenanceEnabled?: boolean;
  maintenanceFailurePolicy?: string;
  setupPackages?: string[];
  setupSecretNames?: string[];
}

export interface WorkspaceService {
  name: string;
  status: string;
  ports: { internal: number; external?: number }[];
  [key: string]: unknown;
}

export interface WorkspaceProcess {
  id: string;
  command: string;
  status: string;
  startedAt: string;
  pid?: number;
  [key: string]: unknown;
}

export interface GitStatus {
  branch: string;
  ahead: number;
  behind: number;
  staged: string[];
  modified: string[];
  untracked: string[];
  deleted: string[];
}

export interface GitDiff {
  files: { path: string; additions: number; deletions: number; patch?: string }[];
}

export interface PrDraft {
  id: string;
  title: string;
  targetBranch: string;
  branchName?: string;
  body?: string;
  status: string;
  createdAt: string;
  workspaceId?: string;
  [key: string]: unknown;
}

export interface AuditEntry {
  timestamp: string;
  clientId: string;
  workspaceId?: string;
  tool: string;
  result: string;
  risk: string;
  error?: string;
  [key: string]: unknown;
}

export interface Approval {
  id: string;
  action: string;
  risk: string;
  status: string;
  reason: string;
  createdAt: string;
  workspaceId?: string;
  request?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface GitHubStatus {
  enabled: boolean;
  mode: string;
  createsRemotePr: boolean;
  appConfigured: boolean;
  installUrl?: string;
  [key: string]: unknown;
}

export interface GitHubRepo {
  id: string;
  fullName: string;
  defaultBranch: string;
  cloneUrl: string;
  htmlUrl: string;
  installationId?: string;
  visibility?: string;
  status: string;
  [key: string]: unknown;
}

export interface Secret {
  name: string;
  setup: boolean;
  value?: string;
  [key: string]: unknown;
}

export interface Template {
  id: string;
  name: string;
  description?: string;
  [key: string]: unknown;
}

export interface SetupCache {
  id: string;
  workspaceId: string;
  image: string;
  createdAt: string;
  sizeBytes?: number;
  [key: string]: unknown;
}

export interface RuntimeConfig {
  dataDir: string;
  httpHost: string;
  httpPort: number;
  publicUrl: string;
  oauthEnabled: boolean;
  oauthMode: string;
  cloudConfigured: boolean;
  cloudProfile?: CloudProfile;
  dashboardTokenConfigured: boolean;
  approvalSecretConfigured: boolean;
  approvalRiskThreshold: string;
  [key: string]: unknown;
}
