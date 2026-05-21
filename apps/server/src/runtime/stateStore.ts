import fs from "node:fs/promises";
import path from "node:path";
import type {
  Approval,
  GitHubRepoSource,
  GitWorkspaceSource,
  ManagedProcess,
  Preview,
  Project,
  PullRequestDraft,
  RuntimeProviderName,
  RuntimeState,
  Workspace,
  WorkspaceStatus
} from "@vynodea/shared";
import { sqliteSchema } from "../db/schema.js";

type Database = import("node:sqlite").DatabaseSync;

const emptyState: RuntimeState = {
  projects: [],
  workspaces: [],
  approvals: [],
  processes: [],
  previews: [],
  githubRepoSources: [],
  gitWorkspaceSources: [],
  pullRequestDrafts: []
};

export class StateStore {
  private db?: Database;

  constructor(
    private readonly dbPath: string,
    private readonly legacyStatePath?: string
  ) {}

  async read(): Promise<RuntimeState> {
    const db = await this.open();
    const state: RuntimeState = {
      projects: db.prepare("select * from projects order by created_at").all().map(projectFromRow),
      workspaces: db.prepare("select * from workspaces order by created_at").all().map(workspaceFromRow),
      approvals: db.prepare("select * from approvals order by created_at").all().map(approvalFromRow),
      processes: db.prepare("select * from processes order by started_at").all().map(processFromRow),
      previews: db.prepare("select * from previews order by created_at").all().map(previewFromRow),
      githubRepoSources: db.prepare("select * from github_repo_sources order by created_at").all().map(githubRepoSourceFromRow),
      gitWorkspaceSources: db.prepare("select * from git_workspace_sources order by prepared_at").all().map(gitWorkspaceSourceFromRow),
      pullRequestDrafts: db.prepare("select * from pull_request_drafts order by created_at").all().map(pullRequestDraftFromRow),
      currentWorkspaceId: getSetting(db, "current_workspace_id")
    };
    return state;
  }

  async getSetting(key: string): Promise<string | undefined> {
    const db = await this.open();
    return getSetting(db, key);
  }

  async setSetting(key: string, value: string | undefined): Promise<void> {
    const db = await this.open();
    db.exec("begin immediate");
    try {
      db.prepare("delete from runtime_settings where key = ?").run(key);
      if (value !== undefined) {
        db.prepare("insert into runtime_settings (key, value) values (?, ?)").run(key, value);
      }
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  }

  async write(state: RuntimeState): Promise<void> {
    const db = await this.open();
    db.exec("begin immediate");
    try {
      db.exec("delete from projects");
      db.exec("delete from workspaces");
      db.exec("delete from approvals");
      db.exec("delete from processes");
      db.exec("delete from previews");
      db.exec("delete from github_repo_sources");
      db.exec("delete from git_workspace_sources");
      db.exec("delete from pull_request_drafts");
      db.exec("delete from runtime_settings where key = 'current_workspace_id'");

      const insertProject = db.prepare(
        "insert into projects (id, owner_id, name, slug, created_at, archived_at) values (?, null, ?, ?, ?, ?)"
      );
      for (const project of state.projects) {
        insertProject.run(project.id, project.name, project.slug, project.createdAt, project.archivedAt ?? null);
      }

      const insertWorkspace = db.prepare(
        `insert into workspaces (
          id, project_id, name, slug, runtime_provider, root_path, repo_path, status,
          network_policy, runtime_image, runtime_env_json, container_name, network_name, setup_script, setup_script_enabled,
          maintenance_script, maintenance_script_enabled, maintenance_failure_policy,
          setup_package_presets_json, setup_packages_json, setup_secret_names_json,
          setup_cache_enabled, setup_cache_image, setup_cache_created_at, setup_cache_status, setup_cache_stale_reason, setup_cache_fingerprint,
          runtime_profile_applied_fingerprint,
          setup_last_status, setup_last_run_at, setup_last_exit_code, setup_last_log_path,
          maintenance_last_status, maintenance_last_run_at, maintenance_last_exit_code, maintenance_last_log_path,
          created_at, last_used_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const workspace of state.workspaces) {
        insertWorkspace.run(
          workspace.id,
          workspace.projectId,
          workspace.name,
          workspace.slug,
          workspace.runtimeProvider,
          workspace.rootPath,
          workspace.repoPath,
          workspace.status,
          workspace.networkPolicy,
          workspace.runtimeImage ?? null,
          JSON.stringify(workspace.runtimeEnv ?? {}),
          workspace.containerName ?? null,
          workspace.networkName ?? null,
          workspace.setupScript ?? null,
          workspace.setupScriptEnabled ? 1 : 0,
          workspace.maintenanceScript ?? null,
          workspace.maintenanceScriptEnabled ? 1 : 0,
          workspace.maintenanceFailurePolicy ?? null,
          JSON.stringify(workspace.setupPackagePresets ?? []),
          JSON.stringify(workspace.setupPackages ?? []),
          JSON.stringify(workspace.setupSecretNames ?? []),
          workspace.setupCacheEnabled === false ? 0 : 1,
          workspace.setupCacheImage ?? null,
          workspace.setupCacheCreatedAt ?? null,
          workspace.setupCacheStatus ?? null,
          workspace.setupCacheStaleReason ?? null,
          workspace.setupCacheFingerprint ?? null,
          workspace.runtimeProfileAppliedFingerprint ?? null,
          workspace.setupLastStatus ?? null,
          workspace.setupLastRunAt ?? null,
          workspace.setupLastExitCode ?? null,
          workspace.setupLastLogPath ?? null,
          workspace.maintenanceLastStatus ?? null,
          workspace.maintenanceLastRunAt ?? null,
          workspace.maintenanceLastExitCode ?? null,
          workspace.maintenanceLastLogPath ?? null,
          workspace.createdAt,
          workspace.lastUsedAt
        );
      }

      const insertApproval = db.prepare(
        `insert into approvals (
          id, client_id, workspace_id, action, risk, request_json, status, reason,
          expires_at, created_at, resolved_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const approval of state.approvals) {
        insertApproval.run(
          approval.id,
          approval.clientId,
          approval.workspaceId ?? null,
          approval.action,
          approval.risk,
          JSON.stringify(approval.request),
          approval.status,
          approval.reason,
          approval.expiresAt,
          approval.createdAt,
          approval.resolvedAt ?? null
        );
      }

      const insertProcess = db.prepare(
        `insert into processes (
          id, workspace_id, cmd, cwd, status, risk, started_at, ended_at, exit_code, log_path
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const processRecord of state.processes) {
        insertProcess.run(
          processRecord.id,
          processRecord.workspaceId,
          processRecord.cmd,
          processRecord.cwd,
          processRecord.status,
          processRecord.risk,
          processRecord.startedAt,
          processRecord.endedAt ?? null,
          processRecord.exitCode ?? null,
          processRecord.logPath
        );
      }

      const insertPreview = db.prepare(
        `insert into previews (
          id, workspace_id, port, host, host_port, url, status, created_at, closed_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const preview of state.previews) {
        insertPreview.run(
          preview.id,
          preview.workspaceId,
          preview.port,
          preview.host,
          preview.hostPort,
          preview.url,
          preview.status,
          preview.createdAt,
          preview.closedAt ?? null
        );
      }

      const insertGithubRepoSource = db.prepare(
        `insert into github_repo_sources (
          id, provider, owner, repo, full_name, clone_url, html_url, default_branch,
          target_branch, installation_id, visibility, status, created_at, updated_at,
          last_fetched_at, last_error
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const source of state.githubRepoSources) {
        insertGithubRepoSource.run(
          source.id,
          source.provider,
          source.owner,
          source.repo,
          source.fullName,
          source.cloneUrl,
          source.htmlUrl,
          source.defaultBranch,
          source.targetBranch,
          source.installationId ?? null,
          source.visibility ?? null,
          source.status,
          source.createdAt,
          source.updatedAt,
          source.lastFetchedAt ?? null,
          source.lastError ?? null
        );
      }

      const insertGitWorkspaceSource = db.prepare(
        `insert into git_workspace_sources (
          workspace_id, repo_source_id, target_branch, work_branch, base_sha,
          source_head_sha, mirror_path, prepared_at, last_fetched_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const source of state.gitWorkspaceSources) {
        insertGitWorkspaceSource.run(
          source.workspaceId,
          source.repoSourceId,
          source.targetBranch,
          source.workBranch,
          source.baseSha,
          source.sourceHeadSha,
          source.mirrorPath,
          source.preparedAt,
          source.lastFetchedAt ?? null
        );
      }

      const insertPullRequestDraft = db.prepare(
        `insert into pull_request_drafts (
          id, workspace_id, title, description, branch_name, target_branch, base_sha,
          work_ref, source_repo, diff_path, paths_json, status, created_by,
          created_at, updated_at, published_at, published_url, published_number,
          published_branch, published_head_sha
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const draft of state.pullRequestDrafts) {
        insertPullRequestDraft.run(
          draft.id,
          draft.workspaceId,
          draft.title,
          draft.description,
          draft.branchName,
          draft.targetBranch,
          draft.baseSha,
          draft.workRef ?? null,
          draft.sourceRepo ?? null,
          draft.diffPath,
          JSON.stringify(draft.paths ?? []),
          draft.status,
          draft.createdBy,
          draft.createdAt,
          draft.updatedAt,
          draft.publishedAt ?? null,
          draft.publishedUrl ?? null,
          draft.publishedNumber ?? null,
          draft.publishedBranch ?? null,
          draft.publishedHeadSha ?? null
        );
      }

      if (state.currentWorkspaceId) {
        db.prepare("insert into runtime_settings (key, value) values ('current_workspace_id', ?)").run(state.currentWorkspaceId);
      }
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  }

  private async open(): Promise<Database> {
    if (this.db) return this.db;
    await fs.mkdir(path.dirname(this.dbPath), { recursive: true });
    const { DatabaseSync } = await importSqlite();
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("pragma journal_mode = wal");
    this.db.exec("pragma foreign_keys = on");
    this.db.exec(sqliteSchema);
    this.applyLightweightMigrations(this.db);
    await this.migrateLegacyJsonIfNeeded();
    return this.db;
  }

  private applyLightweightMigrations(db: Database): void {
    addColumnIfMissing(db, "workspaces", "setup_script", "text");
    addColumnIfMissing(db, "workspaces", "setup_script_enabled", "integer not null default 0");
    addColumnIfMissing(db, "workspaces", "maintenance_script", "text");
    addColumnIfMissing(db, "workspaces", "maintenance_script_enabled", "integer not null default 0");
    addColumnIfMissing(db, "workspaces", "maintenance_failure_policy", "text");
    addColumnIfMissing(db, "workspaces", "runtime_image", "text");
    addColumnIfMissing(db, "workspaces", "runtime_env_json", "text");
    addColumnIfMissing(db, "workspaces", "setup_package_presets_json", "text");
    addColumnIfMissing(db, "workspaces", "setup_packages_json", "text");
    addColumnIfMissing(db, "workspaces", "setup_secret_names_json", "text");
    addColumnIfMissing(db, "workspaces", "setup_cache_enabled", "integer not null default 1");
    addColumnIfMissing(db, "workspaces", "setup_cache_image", "text");
    addColumnIfMissing(db, "workspaces", "setup_cache_created_at", "text");
    addColumnIfMissing(db, "workspaces", "setup_cache_status", "text");
    addColumnIfMissing(db, "workspaces", "setup_cache_stale_reason", "text");
    addColumnIfMissing(db, "workspaces", "setup_cache_fingerprint", "text");
    addColumnIfMissing(db, "workspaces", "runtime_profile_applied_fingerprint", "text");
    addColumnIfMissing(db, "workspaces", "setup_last_status", "text");
    addColumnIfMissing(db, "workspaces", "setup_last_run_at", "text");
    addColumnIfMissing(db, "workspaces", "setup_last_exit_code", "integer");
    addColumnIfMissing(db, "workspaces", "setup_last_log_path", "text");
    addColumnIfMissing(db, "workspaces", "maintenance_last_status", "text");
    addColumnIfMissing(db, "workspaces", "maintenance_last_run_at", "text");
    addColumnIfMissing(db, "workspaces", "maintenance_last_exit_code", "integer");
    addColumnIfMissing(db, "workspaces", "maintenance_last_log_path", "text");
    addColumnIfMissing(db, "pull_request_drafts", "published_url", "text");
    addColumnIfMissing(db, "pull_request_drafts", "published_number", "integer");
    addColumnIfMissing(db, "pull_request_drafts", "published_branch", "text");
    addColumnIfMissing(db, "pull_request_drafts", "published_head_sha", "text");
  }

  private async migrateLegacyJsonIfNeeded(): Promise<void> {
    if (!this.db || !this.legacyStatePath) return;
    const existingProject = this.db.prepare("select id from projects limit 1").get();
    if (existingProject) return;
    try {
      const raw = await fs.readFile(this.legacyStatePath, "utf8");
      const legacy = normalizeState(JSON.parse(raw) as Partial<RuntimeState>);
      await this.write(legacy);
      await fs.rename(this.legacyStatePath, `${this.legacyStatePath}.migrated`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
}

async function importSqlite(): Promise<typeof import("node:sqlite")> {
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
    const message = typeof warning === "string" ? warning : warning.message;
    if (message.includes("SQLite is an experimental feature")) {
      return;
    }
    return (originalEmitWarning as (...input: unknown[]) => void).call(process, warning, ...args);
  }) as typeof process.emitWarning;
  try {
    return await import("node:sqlite");
  } finally {
    process.emitWarning = originalEmitWarning;
  }
}

function normalizeState(state: Partial<RuntimeState>): RuntimeState {
  return {
    projects: state.projects ?? emptyState.projects,
    workspaces: state.workspaces ?? emptyState.workspaces,
    approvals: state.approvals ?? emptyState.approvals,
    processes: state.processes ?? emptyState.processes,
    previews: state.previews ?? emptyState.previews,
    githubRepoSources: state.githubRepoSources ?? emptyState.githubRepoSources,
    gitWorkspaceSources: state.gitWorkspaceSources ?? emptyState.gitWorkspaceSources,
    pullRequestDrafts: state.pullRequestDrafts ?? emptyState.pullRequestDrafts,
    currentWorkspaceId: state.currentWorkspaceId
  };
}

function getSetting(db: Database, key: string): string | undefined {
  const row = db.prepare("select value from runtime_settings where key = ?").get(key) as { value?: string } | undefined;
  return row?.value || undefined;
}

function addColumnIfMissing(db: Database, table: string, column: string, definition: string): void {
  const columns = db.prepare(`pragma table_info(${table})`).all() as Array<{ name?: string }>;
  if (columns.some((item) => item.name === column)) return;
  db.exec(`alter table ${table} add column ${column} ${definition}`);
}

function projectFromRow(row: unknown): Project {
  const record = row as Record<string, string | null>;
  return {
    id: stringValue(record.id),
    name: stringValue(record.name),
    slug: stringValue(record.slug),
    createdAt: stringValue(record.created_at),
    archivedAt: nullableString(record.archived_at)
  };
}

function workspaceFromRow(row: unknown): Workspace {
  const record = row as Record<string, string | number | null>;
  return {
    id: stringValue(record.id),
    projectId: stringValue(record.project_id),
    name: stringValue(record.name),
    slug: stringValue(record.slug),
    runtimeProvider: stringValue(record.runtime_provider) as RuntimeProviderName,
    rootPath: stringValue(record.root_path),
    repoPath: stringValue(record.repo_path),
    status: stringValue(record.status) as WorkspaceStatus,
    networkPolicy: stringValue(record.network_policy) as Workspace["networkPolicy"],
    runtimeImage: nullableString(record.runtime_image),
    runtimeEnv: parseStringRecord(nullableString(record.runtime_env_json)),
    containerName: nullableString(record.container_name),
    networkName: nullableString(record.network_name),
    setupScript: nullableString(record.setup_script),
    setupScriptEnabled: Boolean(record.setup_script_enabled),
    maintenanceScript: nullableString(record.maintenance_script),
    maintenanceScriptEnabled: Boolean(record.maintenance_script_enabled),
    maintenanceFailurePolicy: nullableString(record.maintenance_failure_policy) === "fail" ? "fail" : "continue",
    setupPackagePresets: parseStringArray(nullableString(record.setup_package_presets_json)),
    setupPackages: parseStringArray(nullableString(record.setup_packages_json)),
    setupSecretNames: parseStringArray(nullableString(record.setup_secret_names_json)),
    setupCacheEnabled: record.setup_cache_enabled === null || record.setup_cache_enabled === undefined ? true : Boolean(record.setup_cache_enabled),
    setupCacheImage: nullableString(record.setup_cache_image),
    setupCacheCreatedAt: nullableString(record.setup_cache_created_at),
    setupCacheStatus: nullableString(record.setup_cache_status) as Workspace["setupCacheStatus"],
    setupCacheStaleReason: nullableString(record.setup_cache_stale_reason),
    setupCacheFingerprint: nullableString(record.setup_cache_fingerprint),
    runtimeProfileAppliedFingerprint: nullableString(record.runtime_profile_applied_fingerprint),
    setupLastStatus: nullableString(record.setup_last_status) as Workspace["setupLastStatus"],
    setupLastRunAt: nullableString(record.setup_last_run_at),
    setupLastExitCode: nullableNumber(record.setup_last_exit_code) ?? null,
    setupLastLogPath: nullableString(record.setup_last_log_path),
    maintenanceLastStatus: nullableString(record.maintenance_last_status) as Workspace["maintenanceLastStatus"],
    maintenanceLastRunAt: nullableString(record.maintenance_last_run_at),
    maintenanceLastExitCode: nullableNumber(record.maintenance_last_exit_code) ?? null,
    maintenanceLastLogPath: nullableString(record.maintenance_last_log_path),
    createdAt: stringValue(record.created_at),
    lastUsedAt: stringValue(record.last_used_at)
  };
}

function approvalFromRow(row: unknown): Approval {
  const record = row as Record<string, string | null>;
  return {
    id: stringValue(record.id),
    clientId: stringValue(record.client_id),
    workspaceId: nullableString(record.workspace_id),
    action: stringValue(record.action),
    risk: stringValue(record.risk) as Approval["risk"],
    request: JSON.parse(stringValue(record.request_json)) as Record<string, unknown>,
    status: stringValue(record.status) as Approval["status"],
    reason: stringValue(record.reason),
    expiresAt: stringValue(record.expires_at),
    createdAt: stringValue(record.created_at),
    resolvedAt: nullableString(record.resolved_at)
  };
}

function processFromRow(row: unknown): ManagedProcess {
  const record = row as Record<string, string | number | null>;
  return {
    id: stringValue(record.id),
    workspaceId: stringValue(record.workspace_id),
    cmd: stringValue(record.cmd),
    cwd: stringValue(record.cwd),
    status: stringValue(record.status) as ManagedProcess["status"],
    risk: stringValue(record.risk) as ManagedProcess["risk"],
    startedAt: stringValue(record.started_at),
    endedAt: nullableString(record.ended_at),
    exitCode: typeof record.exit_code === "number" ? record.exit_code : null,
    logPath: stringValue(record.log_path)
  };
}

function previewFromRow(row: unknown): Preview {
  const record = row as Record<string, string | number | null>;
  return {
    id: stringValue(record.id),
    workspaceId: stringValue(record.workspace_id),
    port: numberValue(record.port),
    host: stringValue(record.host),
    hostPort: numberValue(record.host_port),
    url: stringValue(record.url),
    status: stringValue(record.status) as Preview["status"],
    createdAt: stringValue(record.created_at),
    closedAt: nullableString(record.closed_at)
  };
}

function githubRepoSourceFromRow(row: unknown): GitHubRepoSource {
  const record = row as Record<string, string | null>;
  return {
    id: stringValue(record.id),
    provider: "github",
    owner: stringValue(record.owner),
    repo: stringValue(record.repo),
    fullName: stringValue(record.full_name),
    cloneUrl: stringValue(record.clone_url),
    htmlUrl: stringValue(record.html_url),
    defaultBranch: stringValue(record.default_branch),
    targetBranch: stringValue(record.target_branch),
    installationId: nullableString(record.installation_id),
    visibility: (nullableString(record.visibility) ?? "unknown") as GitHubRepoSource["visibility"],
    status: stringValue(record.status) as GitHubRepoSource["status"],
    createdAt: stringValue(record.created_at),
    updatedAt: stringValue(record.updated_at),
    lastFetchedAt: nullableString(record.last_fetched_at),
    lastError: nullableString(record.last_error)
  };
}

function gitWorkspaceSourceFromRow(row: unknown): GitWorkspaceSource {
  const record = row as Record<string, string | null>;
  return {
    workspaceId: stringValue(record.workspace_id),
    repoSourceId: stringValue(record.repo_source_id),
    targetBranch: stringValue(record.target_branch),
    workBranch: stringValue(record.work_branch),
    baseSha: stringValue(record.base_sha),
    sourceHeadSha: stringValue(record.source_head_sha),
    mirrorPath: stringValue(record.mirror_path),
    preparedAt: stringValue(record.prepared_at),
    lastFetchedAt: nullableString(record.last_fetched_at)
  };
}

function pullRequestDraftFromRow(row: unknown): PullRequestDraft {
  const record = row as Record<string, string | null>;
  return {
    id: stringValue(record.id),
    workspaceId: stringValue(record.workspace_id),
    title: stringValue(record.title),
    description: stringValue(record.description),
    branchName: stringValue(record.branch_name),
    targetBranch: stringValue(record.target_branch),
    baseSha: stringValue(record.base_sha),
    workRef: nullableString(record.work_ref),
    sourceRepo: nullableString(record.source_repo),
    diffPath: stringValue(record.diff_path),
    paths: JSON.parse(stringValue(record.paths_json) || "[]") as string[],
    status: stringValue(record.status) as PullRequestDraft["status"],
    createdBy: stringValue(record.created_by) as PullRequestDraft["createdBy"],
    createdAt: stringValue(record.created_at),
    updatedAt: stringValue(record.updated_at),
    publishedAt: nullableString(record.published_at),
    publishedUrl: nullableString(record.published_url),
    publishedNumber: nullableNumber(record.published_number),
    publishedBranch: nullableString(record.published_branch),
    publishedHeadSha: nullableString(record.published_head_sha)
  };
}

function stringValue(value: unknown): string {
  if (typeof value !== "string") return "";
  return value;
}

function nullableString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number {
  return typeof value === "number" ? value : Number(value);
}

function nullableNumber(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value) return Number(value);
  return undefined;
}

function parseStringArray(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function parseStringRecord(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return {};
  }
}
