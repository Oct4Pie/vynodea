// SPDX-License-Identifier: Apache-2.0
import type { ApprovalAction } from "./approvals.js";
import type { AuditResult } from "./schemas.js";

export type RuntimeProviderName = "docker" | "podman" | "containerd" | "device";

export type PermissionMode = "read-only" | "workspace-write" | "full-access";

export type ApprovalMode = "ask-risky" | "ask-writes" | "rules-only";

// Bypass is not a stored mode: it sits on top of the stored one, so turning it off or letting it expire restores that mode.
export interface BypassGrant {
  since: string;
  until?: string;
}

export type RuleEffect = "allow" | "ask" | "deny";

export type RuleTool = "exec" | "read" | "write";

export interface PermissionRule {
  id: string;
  effect: RuleEffect;
  tool: RuleTool;
  pattern: string;
  workspaceId?: string;
  builtIn?: boolean;
}

export interface WorkspaceCheckpoint {
  id: string;
  workspaceId: string;
  kind: "git" | "files";
  createdAt: string;
  sessionId?: string;
  ref?: string;
  commit?: string;
  files?: string[];
}

export interface WorkspaceAccess {
  folder: string;
  opened: boolean;
  mode: PermissionMode | "bypass";
  bypass: boolean;
  bypassUntil?: string;
  bypassScope?: "workspace" | "runtime";
  approvals: ApprovalMode;
  /** What commands get. Without the OS sandbox they always reach the network. */
  network: boolean;
  savedNetworkPolicy: NetworkPolicy;
  restrictReads: boolean;
  sandbox: { available: boolean; enforced: boolean; detail: string };
  readableRoots: string[];
  /** What commands can read. The OS sandbox limits writes, not reads. */
  commandReads: string;
  writableRoots: string[];
  allowedRoots: string[];
}

export type RuntimeLocation = "container" | "device";

export type WorkspaceStatus = "created" | "running" | "stopped" | "error";

export type RiskLevel = "safe" | "medium" | "high" | "blocked";


export type ApprovalStatus = "pending" | "approved" | "denied" | "expired" | "used";

export type ManagedProcessStatus = "running" | "exited" | "stopped" | "error" | "unknown";

export type NetworkPolicy = "offline" | "deps" | "dev" | "open";

export type WorkspaceSetupStatus = "not_configured" | "skipped" | "running" | "success" | "failed";
export type WorkspaceRuntimeProfileStatus = "applied" | "recreate_required";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue | undefined };

export interface WorkspaceSetupDoctorCheck {
  level: "ok" | "warn" | "fail";
  label: string;
  detail?: string;
}

export interface WorkspaceSetupDoctor {
  workspace?: Workspace;
  checks: WorkspaceSetupDoctorCheck[];
  nextActions: string[];
}

export interface SetupCacheEntry {
  image: string;
  imageId?: string;
  workspaceId?: string;
  workspaceName?: string;
  status: "empty" | "ready" | "failed" | "stale" | "missing" | "orphaned";
  active: boolean;
  sizeBytes?: number;
  createdAt?: string;
  staleReason?: string;
}

export interface SetupPackagePreset {
  name: string;
  label: string;
  description: string;
  packages: string[];
}

export interface RuntimeImagePreset {
  name: string;
  label: string;
  description: string;
  image: string;
}

export interface RuntimeCapabilityFlag {
  supported: boolean;
  detail?: string;
}

export interface PermissionModeCapability {
  mode: PermissionMode;
  label: string;
  description: string;
  available: boolean;
  unavailableReason?: string;
  filesystemIsolation: RuntimeCapabilityFlag;
  networkIsolation: RuntimeCapabilityFlag;
}

export interface RuntimeProviderCapability {
  provider: RuntimeProviderName;
  location: RuntimeLocation;
  label: string;
  description: string;
  available: boolean;
  unavailableReason?: string;
  defaultPermissionMode?: PermissionMode;
  permissionModes?: PermissionModeCapability[];
  capabilities: {
    persistentServices: RuntimeCapabilityFlag;
    setupCache: RuntimeCapabilityFlag;
    sidecars: RuntimeCapabilityFlag;
    previews: RuntimeCapabilityFlag;
    hostFilesystem: RuntimeCapabilityFlag;
  };
}

export interface SetupScriptTemplate {
  name: string;
  label: string;
  description: string;
  script: string;
}

export interface RuntimeOrphanResource {
  type: "container" | "network" | "volume";
  name: string;
  workspaceId?: string;
  status?: string;
}

export interface RuntimeOrphanCleanupResult {
  resources: RuntimeOrphanResource[];
  removed: RuntimeOrphanResource[];
}

export interface Project {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  archivedAt?: string;
}

export interface Workspace {
  id: string;
  projectId: string;
  name: string;
  slug: string;
  runtimeProvider: RuntimeProviderName;
  rootPath: string;
  repoPath: string;
  status: WorkspaceStatus;
  createdAt: string;
  lastUsedAt: string;
  networkPolicy: NetworkPolicy;
  permissionMode?: PermissionMode;
  approvalMode?: ApprovalMode;
  folderPath?: string;
  readableDirs?: string[];
  writableDirs?: string[];
  /** Sandboxed commands may only read the folder, extra folders, temp and toolchain paths. */
  restrictReads?: boolean;
  bypassGrant?: BypassGrant;
  bypass?: boolean;
  access?: WorkspaceAccess;
  runtimeImage?: string;
  runtimeEnv?: Record<string, string>;
  containerName?: string;
  networkName?: string;
  setupScript?: string;
  setupScriptEnabled?: boolean;
  maintenanceScript?: string;
  maintenanceScriptEnabled?: boolean;
  maintenanceFailurePolicy?: "continue" | "fail";
  setupPackagePresets?: string[];
  setupPackages?: string[];
  setupSecretNames?: string[];
  setupCacheEnabled?: boolean;
  setupCacheImage?: string;
  setupCacheCreatedAt?: string;
  setupCacheStatus?: "empty" | "ready" | "failed" | "stale";
  setupCacheStaleReason?: string;
  setupCacheFingerprint?: string;
  runtimeProfileAppliedFingerprint?: string;
  runtimeProfileStatus?: WorkspaceRuntimeProfileStatus;
  setupLastStatus?: WorkspaceSetupStatus;
  setupLastRunAt?: string;
  setupLastExitCode?: number | null;
  setupLastLogPath?: string;
  maintenanceLastStatus?: WorkspaceSetupStatus;
  maintenanceLastRunAt?: string;
  maintenanceLastExitCode?: number | null;
  maintenanceLastLogPath?: string;
  source?: WorkspaceSourceSummary;
}

export interface RuntimeState {
  projects: Project[];
  workspaces: Workspace[];
  approvals: Approval[];
  processes: ManagedProcess[];
  previews: Preview[];
  githubRepoSources: GitHubRepoSource[];
  gitWorkspaceSources: GitWorkspaceSource[];
  pullRequestDrafts: PullRequestDraft[];
}

export interface ExecInput {
  workspaceId: string;
  cmd: string;
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  service?: string;
  approvalId?: string;
  env?: Record<string, string>;
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  risk: RiskLevel;
}

export interface Approval {
  id: string;
  clientId: string;
  sessionId?: string;
  workspaceId?: string;
  action: ApprovalAction;
  risk: Exclude<RiskLevel, "safe">;
  request: JsonObject;
  requestHash: string;
  status: ApprovalStatus;
  reason: string;
  createdAt: string;
  expiresAt: string;
  resolvedAt?: string;
  resolvedBy?: "operator" | "agent";
  usedAt?: string;
  rule?: string;
}

export interface ManagedProcess {
  id: string;
  workspaceId: string;
  cmd: string;
  cwd: string;
  status: ManagedProcessStatus;
  risk: RiskLevel;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  logPath: string;
  portHint?: number;
  urlHint?: string;
  startNote?: string;
  lifecycleNote?: string;
  runtimeOwned?: boolean;
  agentId?: string;
  // pid and controller instance of the runtime that holds the child process.
  owner?: string;
  stopToolCall?: { tool: "exec_manage"; arguments: { action: "stop"; processId: string } };
  logsToolCall?: { tool: "exec_inspect"; arguments: { action: "logs"; processId: string } };
}

export interface Service {
  name: string;
  image: string;
  role: "dev" | "database" | "cache" | "worker" | "preview";
  status: WorkspaceStatus;
  ports: Array<{
    containerPort: number;
    host?: string;
    hostPort?: number;
  }>;
}

export interface Preview {
  id: string;
  workspaceId: string;
  port: number;
  host: string;
  hostPort: number;
  url: string;
  status: "open" | "closed";
  createdAt: string;
  closedAt?: string;
  reachable?: boolean;
  httpStatus?: number | null;
  checkedAt?: string;
  authRequired?: boolean;
  authHint?: string;
  tokenParamSupported?: boolean;
  loginSelector?: string;
}

export interface GitHubRepoSource {
  id: string;
  provider: "github";
  owner: string;
  repo: string;
  fullName: string;
  cloneUrl: string;
  htmlUrl: string;
  defaultBranch: string;
  targetBranch: string;
  installationId?: string;
  visibility?: "public" | "private" | "internal" | "unknown";
  status: "available" | "error";
  createdAt: string;
  updatedAt: string;
  lastFetchedAt?: string;
  lastError?: string;
}

export interface GitWorkspaceSource {
  workspaceId: string;
  repoSourceId: string;
  targetBranch: string;
  workBranch: string;
  baseSha: string;
  sourceHeadSha: string;
  mirrorPath: string;
  preparedAt: string;
  lastFetchedAt?: string;
}

export interface WorkspaceSourceSummary {
  kind: "github";
  repoSourceId: string;
  fullName: string;
  targetBranch: string;
  workBranch: string;
  baseSha: string;
  sourceHeadSha: string;
}

export interface PullRequestDraft {
  id: string;
  workspaceId: string;
  title: string;
  description: string;
  branchName: string;
  targetBranch: string;
  baseSha: string;
  workRef?: string;
  sourceRepo?: string;
  diffPath: string;
  paths?: string[];
  status: "draft" | "rejected" | "published";
  createdBy: "agent" | "user";
  createdAt: string;
  updatedAt: string;
  publishedAt?: string;
  publishedUrl?: string;
  publishedNumber?: number;
  publishedBranch?: string;
  publishedHeadSha?: string;
  generatedArtifactGroups?: Array<{ source: string; artifacts: string[] }>;
  baseOutdated?: boolean;
  conflictCheck?: string;
}

export interface WorkspaceSourceStatus {
  workspaceId: string;
  branch: string | null;
  localHead: string;
  sourceBaseSha?: string;
  sourceHeadSha?: string;
  remoteHeadSha?: string;
  aheadBy: number;
  behindBy: number;
  uncommittedTrackedFiles: string[];
  untrackedFiles: string[];
  untrackedRuntimeArtifacts: string[];
  runtimeArtifactsIgnored: boolean;
  generatedArtifactGroups: Array<{ source: string; artifacts: string[] }>;
  stashes: Array<{ ref: string; message: string }>;
  draftPRs: PullRequestDraft[];
  publishedPRs: PullRequestDraft[];
  safeToRefresh: boolean;
  recommendedNextAction: string;
}

export interface WorkspaceSnapshot {
  id: string;
  workspaceId: string;
  label?: string;
  createdAt: string;
}

export interface SecretMetadata {
  workspaceId: string;
  name: string;
  updatedAt: string;
}

export interface AuditLogEntry {
  timestamp: string;
  clientId: string;
  agentId?: string;
  projectId?: string;
  workspaceId?: string;
  tool: string;
  argsHash: string;
  risk: RiskLevel;
  result: AuditResult;
  error?: string;
  approvalId?: string;
  rule?: string;
  bypass?: boolean;
  mode?: PermissionMode | "bypass";
}

export interface AgentPresence {
  id: string;
  client: string;
  clientVersion?: string;
  clientId?: string;
  workspaceId?: string;
  since: string;
  lastActive: string;
  task: { id: string; title: string } | null;
  recentFiles: string[];
  processes: Array<{ id: string; command: string }>;
}
