// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";
import { approvalActionSchema, approvalModeSchema, permissionModeSchema, runtimeProviderNameSchema, workspaceNetworkPolicySchema } from "@vynodea/shared";
import type {
  Approval,
  ApprovalMode,
  ApprovalStatus,
  BypassGrant,
  GitHubRepoSource,
  GitWorkspaceSource,
  JsonObject,
  JsonValue,
  ManagedProcess,
  ManagedProcessStatus,
  Preview,
  Project,
  PermissionMode,
  PullRequestDraft,
  RuntimeProviderName,
  RuntimeState,
  Workspace,
  WorkspaceSetupStatus,
  WorkspaceStatus
} from "@vynodea/shared";
import { z } from "zod";
import { addedColumns, sqliteSchema } from "../db/schema.js";
import { policyKey, sealMatches, sealOf } from "../policy/policySeal.js";

type Database = import("node:sqlite").DatabaseSync;

const workspaceStatusSchema = z.enum(["created", "running", "stopped", "error"]);
const setupCacheStatusSchema = z.enum(["empty", "ready", "failed", "stale"]);
const workspaceSetupStatusSchema = z.enum(["not_configured", "skipped", "running", "success", "failed"]);
const approvalRiskSchema = z.enum(["medium", "high", "blocked"]);
const approvalStatusSchema = z.enum(["pending", "approved", "denied", "expired", "used"]);
const managedProcessStatusSchema = z.enum(["running", "exited", "stopped", "error", "unknown"]);
const previewStatusSchema = z.enum(["open", "closed"]);
const githubVisibilitySchema = z.enum(["public", "private", "internal", "unknown"]);
const githubRepoSourceStatusSchema = z.enum(["available", "error"]);
const pullRequestDraftStatusSchema = z.enum(["draft", "rejected", "published"]);
const pullRequestDraftCreatedBySchema = z.enum(["agent", "user"]);
const dbScalarSchema = z.union([z.string(), z.number(), z.null(), z.undefined()]);
const dbRowSchema = z.object({}).catchall(dbScalarSchema);
const settingRowSchema = z.object({ value: z.string().optional() });

// Settings that decide what agents may do. They are signed, so an edit made outside Vynodea is noticed.
export const POLICY_SETTING_KEYS = ["allowed_roots", "keep_default_denies", "bypass_lock"] as const;
const SEAL_KEY = "policy_seal";

type Table = "projects" | "workspaces" | "approvals" | "processes" | "previews" | "github_repo_sources" | "git_workspace_sources" | "pull_request_drafts";
type Snapshot = Record<Table, Map<string, string>>;

export interface AgentRecord {
  id: string;
  clientName?: string;
  clientVersion?: string;
  clientId?: string;
  workspaceId?: string;
  startedAt: string;
  lastActiveAt: string;
  files: Array<{ workspaceId: string; path: string; at: string }>;
}

export interface AppRecord {
  clientId: string;
  name?: string;
  firstSeen: string;
  lastSeen: string;
  // null means every workspace.
  workspaceIds: string[] | null;
}

export class StateStore {
  private opening?: Promise<Database>;
  private key?: Buffer;
  private tampered = false;
  // What each state object looked like when read, so write() only touches the rows its caller changed.
  private readonly snapshots = new WeakMap<RuntimeState, Snapshot>();

  constructor(private readonly dbPath: string) {}

  // Set when the stored policy doesn't match its signature. Reads then return the strictest settings.
  policyTampered(): boolean {
    return this.tampered;
  }

  async reseal(): Promise<void> {
    const db = await this.open();
    db.exec("begin immediate");
    try {
      this.writeSeal(db);
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
    this.tampered = false;
  }

  async read(): Promise<RuntimeState> {
    const db = await this.open();
    return inSnapshot(db, () => {
      this.tampered = !this.sealValid(db);
      const state: RuntimeState = {
        projects: db.prepare("select * from projects order by created_at").all().map(projectFromRow),
        workspaces: db.prepare("select * from workspaces order by created_at").all().map(workspaceFromRow),
        approvals: db.prepare("select * from approvals order by created_at").all().flatMap(approvalFromRow),
        processes: db.prepare("select * from processes order by started_at").all().map(processFromRow),
        previews: db.prepare("select * from previews order by created_at").all().map(previewFromRow),
        githubRepoSources: db.prepare("select * from github_repo_sources order by created_at").all().map(githubRepoSourceFromRow),
        gitWorkspaceSources: db.prepare("select * from git_workspace_sources order by prepared_at").all().map(gitWorkspaceSourceFromRow),
        pullRequestDrafts: db.prepare("select * from pull_request_drafts order by created_at").all().map(pullRequestDraftFromRow)
      };
      if (this.tampered) state.workspaces = state.workspaces.map(strictest);
      this.snapshots.set(state, snapshotOf(state));
      return state;
    });
  }

  async saveAgent(agent: AgentRecord): Promise<void> {
    const db = await this.open();
    db.exec("begin immediate");
    try {
      db.prepare("delete from agents where id = ? or last_active_at < ?").run(agent.id, new Date(Date.now() - 86_400_000).toISOString());
      db.prepare(
        "insert into agents (id, client_name, client_version, client_id, workspace_id, started_at, last_active_at, files_json) values (?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(
        agent.id,
        agent.clientName ?? null,
        agent.clientVersion ?? null,
        agent.clientId ?? null,
        agent.workspaceId ?? null,
        agent.startedAt,
        agent.lastActiveAt,
        JSON.stringify(agent.files)
      );
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  }

  async listAgents(): Promise<AgentRecord[]> {
    const db = await this.open();
    return db.prepare("select * from agents order by started_at").all().map(agentFromRow);
  }

  async saveAppSeen(clientId: string, name: string | undefined, at: string): Promise<void> {
    const db = await this.open();
    db.prepare(
      "insert into apps (client_id, name, first_seen, last_seen) values (?, ?, ?, ?) on conflict (client_id) do update set last_seen = excluded.last_seen, name = coalesce(excluded.name, apps.name)"
    ).run(clientId, name ?? null, at, at);
  }

  // A changed seal means the limits can't be trusted, so every app is blocked until the user reseals.
  async listApps(): Promise<AppRecord[]> {
    const db = await this.open();
    return inSnapshot(db, () => {
      this.tampered = !this.sealValid(db);
      const apps = db.prepare("select * from apps order by last_seen desc").all().map(appFromRow);
      return this.tampered ? apps.map((app) => ({ ...app, workspaceIds: [] })) : apps;
    });
  }

  async appWorkspaceIds(clientId: string): Promise<string[] | null> {
    const db = await this.open();
    return inSnapshot(db, () => {
      if (!this.sealValid(db)) return [];
      const row = db.prepare("select * from apps where client_id = ?").get(clientId);
      return row ? appFromRow(row).workspaceIds : null;
    });
  }

  async setAppWorkspaces(clientId: string, workspaceIds: string[] | null): Promise<void> {
    await this.sealedChange((db) => {
      db.prepare("update apps set workspace_ids_json = ? where client_id = ?").run(workspaceIds ? JSON.stringify(workspaceIds) : null, clientId);
    });
  }

  async dropWorkspaceFromApps(workspaceId: string): Promise<void> {
    await this.sealedChange((db) => {
      const update = db.prepare("update apps set workspace_ids_json = ? where client_id = ?");
      for (const app of db.prepare("select * from apps where workspace_ids_json is not null").all().map(appFromRow)) {
        if (app.workspaceIds?.includes(workspaceId)) update.run(JSON.stringify(app.workspaceIds.filter((id) => id !== workspaceId)), app.clientId);
      }
    });
  }

  // Marks an approval used only if it is still approved, so two callers can't both spend it.
  async useApproval(approvalId: string): Promise<boolean> {
    const db = await this.open();
    const result = db.prepare("update approvals set status = 'used', used_at = ? where id = ? and status = 'approved'").run(new Date().toISOString(), approvalId);
    return Number(result.changes) === 1;
  }

  async getSetting(key: string): Promise<string | undefined> {
    const db = await this.open();
    return inSnapshot(db, () => {
      if (isPolicyKey(key)) {
        this.tampered = !this.sealValid(db);
        if (this.tampered) return STRICT_SETTINGS[key];
      }
      return getSetting(db, key);
    });
  }

  async setSetting(key: string, value: string | undefined): Promise<void> {
    const db = await this.open();
    db.exec("begin immediate");
    try {
      const sealed = this.sealValid(db);
      db.prepare("delete from runtime_settings where key = ?").run(key);
      if (value !== undefined) {
        db.prepare("insert into runtime_settings (key, value) values (?, ?)").run(key, value);
      }
      if (sealed) this.writeSeal(db);
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  }

  async write(state: RuntimeState): Promise<void> {
    const db = await this.open();
    const before = this.snapshots.get(state);
    const after = snapshotOf(state);
    db.exec("begin immediate");
    try {
      const sealed = this.sealValid(db);
      const changed = (table: Table, idColumn = "id") => changedRows(db, table, idColumn, before?.[table], after[table]);
      const writeProject = changed("projects");
      const writeWorkspace = changed("workspaces");
      const writeApproval = changed("approvals");
      const writeProcess = changed("processes");
      const writePreview = changed("previews");
      const writeRepoSource = changed("github_repo_sources");
      const writeWorkspaceSource = changed("git_workspace_sources", "workspace_id");
      const writeDraft = changed("pull_request_drafts");
      db.exec("delete from runtime_settings where key = 'current_workspace_id'");

      const insertProject = db.prepare(
        "insert into projects (id, owner_id, name, slug, created_at, archived_at) values (?, null, ?, ?, ?, ?)"
      );
      for (const project of state.projects.filter((item) => writeProject(item.id))) {
        insertProject.run(project.id, project.name, project.slug, project.createdAt, project.archivedAt ?? null);
      }

      const insertWorkspace = db.prepare(
        `insert into workspaces (
          id, project_id, name, slug, runtime_provider, root_path, repo_path, status,
          network_policy, device_access_mode, approval_mode, folder_path, readable_dirs_json, writable_dirs_json, bypass_json, restrict_reads, runtime_image, runtime_env_json, container_name, network_name, setup_script, setup_script_enabled,
          maintenance_script, maintenance_script_enabled, maintenance_failure_policy,
          setup_package_presets_json, setup_packages_json, setup_secret_names_json,
          setup_cache_enabled, setup_cache_image, setup_cache_created_at, setup_cache_status, setup_cache_stale_reason, setup_cache_fingerprint,
          runtime_profile_applied_fingerprint,
          setup_last_status, setup_last_run_at, setup_last_exit_code, setup_last_log_path,
          maintenance_last_status, maintenance_last_run_at, maintenance_last_exit_code, maintenance_last_log_path,
          created_at, last_used_at
        ) values (${Array(45).fill("?").join(", ")})`
      );
      for (const workspace of state.workspaces.filter((item) => writeWorkspace(item.id))) {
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
          workspace.permissionMode ?? null,
          workspace.approvalMode ?? null,
          workspace.folderPath ?? null,
          workspace.readableDirs?.length ? JSON.stringify(workspace.readableDirs) : null,
          workspace.writableDirs?.length ? JSON.stringify(workspace.writableDirs) : null,
          workspace.bypassGrant ? JSON.stringify(workspace.bypassGrant) : null,
          workspace.restrictReads ? 1 : null,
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
          id, client_id, session_id, workspace_id, action, risk, request_json, request_hash, status, reason,
          expires_at, created_at, resolved_at, resolved_by, used_at, rule, agent_name
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const approval of state.approvals.filter((item) => writeApproval(item.id))) {
        insertApproval.run(
          approval.id,
          approval.clientId,
          approval.sessionId ?? null,
          approval.workspaceId ?? null,
          approval.action,
          approval.risk,
          JSON.stringify(approval.request),
          approval.requestHash,
          approval.status,
          approval.reason,
          approval.expiresAt,
          approval.createdAt,
          approval.resolvedAt ?? null,
          approval.resolvedBy ?? null,
          approval.usedAt ?? null,
          approval.rule ?? null,
          approval.agentName ?? null
        );
      }

      const insertProcess = db.prepare(
        `insert into processes (
          id, workspace_id, cmd, cwd, status, risk, started_at, ended_at, exit_code, log_path, agent_id, owner
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const processRecord of state.processes.filter((item) => writeProcess(item.id))) {
        insertProcess.run(
          processRecord.id,
          processRecord.workspaceId,
          processRecord.cmd,
          processRecord.cwd,
          processRecord.status,
          "safe", // The risk column predates rule-only command checks and is not null.
          processRecord.startedAt,
          processRecord.endedAt ?? null,
          processRecord.exitCode ?? null,
          processRecord.logPath,
          processRecord.agentId ?? null,
          processRecord.owner ?? null
        );
      }

      const insertPreview = db.prepare(
        `insert into previews (
          id, workspace_id, port, host, host_port, url, status, created_at, closed_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const preview of state.previews.filter((item) => writePreview(item.id))) {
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
      for (const source of state.githubRepoSources.filter((item) => writeRepoSource(item.id))) {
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
      for (const source of state.gitWorkspaceSources.filter((item) => writeWorkspaceSource(item.workspaceId))) {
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
      for (const draft of state.pullRequestDrafts.filter((item) => writeDraft(item.id))) {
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

      if (sealed) this.writeSeal(db);
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
    this.snapshots.set(state, after);
  }

  private open(): Promise<Database> {
    this.opening ??= this.connect().catch((error: unknown) => {
      this.opening = undefined;
      throw error;
    });
    return this.opening;
  }

  private async connect(): Promise<Database> {
    await fs.mkdir(path.dirname(this.dbPath), { recursive: true });
    const { DatabaseSync } = await importSqlite();
    const db = new DatabaseSync(this.dbPath);
    try {
      // Stdio agents, the dashboard and the CLI each open the database, so wait for a busy writer.
      db.exec("pragma busy_timeout = 5000");
      await useWal(db);
      db.exec("pragma foreign_keys = on");
      const { key, created } = policyKey(path.dirname(this.dbPath));
      this.key = key;
      db.exec("begin immediate");
      try {
        db.exec(sqliteSchema);
        for (const [table, column, type] of addedColumns) {
          const columns = db.prepare(`pragma table_info(${table})`).all().map((row) => String(Reflect.get(Object(row), "name")));
          if (!columns.includes(column)) db.exec(`alter table ${table} add column ${column} ${type}`);
        }
        // First run with signing (or a fresh install): trust what is there and sign it.
        if (!getSetting(db, SEAL_KEY) && (created || !hasPolicy(db))) this.writeSeal(db);
        db.exec("commit");
      } catch (error) {
        db.exec("rollback");
        throw error;
      }
    } catch (error) {
      db.close();
      throw error;
    }
    return db;
  }

  private async sealedChange(change: (db: Database) => void): Promise<void> {
    const db = await this.open();
    db.exec("begin immediate");
    try {
      const sealed = this.sealValid(db);
      change(db);
      if (sealed) this.writeSeal(db);
      db.exec("commit");
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  }

  private sealValid(db: Database): boolean {
    return Boolean(this.key && sealMatches(this.key, policyDigest(db), getSetting(db, SEAL_KEY)));
  }

  private writeSeal(db: Database): void {
    if (!this.key) return;
    db.prepare("delete from runtime_settings where key = ?").run(SEAL_KEY);
    db.prepare("insert into runtime_settings (key, value) values (?, ?)").run(SEAL_KEY, sealOf(this.key, policyDigest(db)));
  }

}

function snapshotOf(state: RuntimeState): Snapshot {
  const rows = <T>(items: T[], key: (item: T) => string) => new Map(items.map((item) => [key(item), JSON.stringify(item)]));
  const byId = (item: { id: string }) => item.id;
  return {
    projects: rows(state.projects, byId),
    workspaces: rows(state.workspaces, byId),
    approvals: rows(state.approvals, byId),
    processes: rows(state.processes, byId),
    previews: rows(state.previews, byId),
    github_repo_sources: rows(state.githubRepoSources, byId),
    git_workspace_sources: rows(state.gitWorkspaceSources, (item) => item.workspaceId),
    pull_request_drafts: rows(state.pullRequestDrafts, byId)
  };
}

// Deletes rows the caller removed or changed and returns a filter for the rows to insert.
// A state that was never read replaces the whole table.
function changedRows(db: Database, table: Table, idColumn: string, before: Map<string, string> | undefined, after: Map<string, string>): (id: string) => boolean {
  if (!before) {
    db.exec(`delete from ${table}`);
    return () => true;
  }
  const remove = db.prepare(`delete from ${table} where ${idColumn} = ?`);
  for (const [id, row] of before) if (after.get(id) !== row) remove.run(id);
  return (id) => {
    if (after.get(id) === before.get(id)) return false;
    remove.run(id);
    return true;
  };
}

function agentFromRow(row: unknown): AgentRecord {
  const record = dbRowSchema.parse(row);
  return {
    id: stringValue(record.id),
    clientName: nullableString(record.client_name),
    clientVersion: nullableString(record.client_version),
    clientId: nullableString(record.client_id),
    workspaceId: nullableString(record.workspace_id),
    startedAt: stringValue(record.started_at),
    lastActiveAt: stringValue(record.last_active_at),
    files: agentFilesSchema.catch([]).parse(JSON.parse(nullableString(record.files_json) ?? "[]"))
  };
}

function appFromRow(row: unknown): AppRecord {
  const record = dbRowSchema.parse(row);
  const ids = nullableString(record.workspace_ids_json);
  return {
    clientId: stringValue(record.client_id),
    name: nullableString(record.name),
    firstSeen: stringValue(record.first_seen),
    lastSeen: stringValue(record.last_seen),
    workspaceIds: ids === undefined ? null : z.array(z.string()).catch([]).parse(JSON.parse(ids))
  };
}

const agentFilesSchema = z.array(z.object({ workspaceId: z.string(), path: z.string(), at: z.string() }));

async function importSqlite(): Promise<typeof import("node:sqlite")> {
  return await import("node:sqlite");
}

// restrict_reads is left out while unset, so seals written before the column existed still match.
function policyDigest(db: Database): unknown {
  const workspaces = db.prepare(
    `select id, runtime_provider, device_access_mode, approval_mode, folder_path, repo_path, root_path,
      readable_dirs_json, writable_dirs_json, bypass_json, restrict_reads, network_policy from workspaces order by id`
  ).all().map((row) => ({ ...row, restrict_reads: Reflect.get(row, "restrict_reads") ?? undefined }));
  // Only limited apps are signed, so a new app showing up doesn't change the seal.
  const apps = db.prepare("select client_id, workspace_ids_json from apps where workspace_ids_json is not null order by client_id").all();
  return { workspaces, settings: Object.fromEntries(POLICY_SETTING_KEYS.map((key) => [key, getSetting(db, key)])), ...(apps.length ? { apps } : {}) };
}

function hasPolicy(db: Database): boolean {
  const digest = policyDigest(db) as { workspaces: unknown[]; settings: Record<string, string | undefined> };
  return digest.workspaces.length > 0 || Object.values(digest.settings).some((value) => value !== undefined);
}

function isPolicyKey(key: string): key is (typeof POLICY_SETTING_KEYS)[number] {
  return (POLICY_SETTING_KEYS as readonly string[]).includes(key);
}

const STRICT_SETTINGS: Record<(typeof POLICY_SETTING_KEYS)[number], string> = {
  allowed_roots: "[]",
  keep_default_denies: "true",
  bypass_lock: JSON.stringify({ by: "Vynodea", at: new Date(0).toISOString(), reason: "Policy settings were changed outside Vynodea." })
};

// Switching to WAL needs the database to itself and doesn't wait on busy_timeout, so
// processes starting together on a new database retry for a moment.
async function useWal(db: Database): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      if (String(Reflect.get(Object(db.prepare("pragma journal_mode").get()), "journal_mode")) !== "wal") db.exec("pragma journal_mode = wal");
      return;
    } catch (error) {
      if (Reflect.get(Object(error), "errcode") !== 5 || attempt >= 100) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 40));
    }
  }
}

// Runs reads against one snapshot. Outside a transaction each statement can see a
// different commit from another process, so a policy and its seal could look mismatched.
function inSnapshot<T>(db: Database, read: () => T): T {
  if (db.isTransaction) return read();
  db.exec("begin");
  try {
    return read();
  } finally {
    db.exec("commit");
  }
}

function strictest(workspace: Workspace): Workspace {
  return {
    ...workspace,
    permissionMode: "read-only",
    approvalMode: "ask-writes",
    bypassGrant: undefined,
    readableDirs: undefined,
    writableDirs: undefined,
    restrictReads: true,
    networkPolicy: "offline"
  };
}

function getSetting(db: Database, key: string): string | undefined {
  const raw = db.prepare("select value from runtime_settings where key = ?").get(key);
  const row = raw === undefined ? undefined : settingRowSchema.parse(raw);
  return row?.value || undefined;
}

function projectFromRow(row: unknown): Project {
  const record = dbRowSchema.parse(row);
  return {
    id: stringValue(record.id),
    name: stringValue(record.name),
    slug: stringValue(record.slug),
    createdAt: stringValue(record.created_at),
    archivedAt: nullableString(record.archived_at)
  };
}

function workspaceFromRow(row: unknown): Workspace {
  const record = dbRowSchema.parse(row);
  return {
    id: stringValue(record.id),
    projectId: stringValue(record.project_id),
    name: stringValue(record.name),
    slug: stringValue(record.slug),
    runtimeProvider: runtimeProviderValue(record.runtime_provider),
    rootPath: stringValue(record.root_path),
    repoPath: stringValue(record.repo_path),
    status: workspaceStatusValue(record.status),
    networkPolicy: networkPolicyValue(record.network_policy),
    permissionMode: permissionModeValue(record.device_access_mode),
    approvalMode: approvalModeValue(record.approval_mode),
    folderPath: nullableString(record.folder_path),
    readableDirs: optionalStringArray(nullableString(record.readable_dirs_json)),
    writableDirs: optionalStringArray(nullableString(record.writable_dirs_json)),
    bypassGrant: bypassGrantValue(nullableString(record.bypass_json)),
    restrictReads: record.restrict_reads ? true : undefined,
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
    setupCacheStatus: setupCacheStatusValue(record.setup_cache_status),
    setupCacheStaleReason: nullableString(record.setup_cache_stale_reason),
    setupCacheFingerprint: nullableString(record.setup_cache_fingerprint),
    runtimeProfileAppliedFingerprint: nullableString(record.runtime_profile_applied_fingerprint),
    setupLastStatus: workspaceSetupStatusValue(record.setup_last_status),
    setupLastRunAt: nullableString(record.setup_last_run_at),
    setupLastExitCode: nullableNumber(record.setup_last_exit_code) ?? null,
    setupLastLogPath: nullableString(record.setup_last_log_path),
    maintenanceLastStatus: workspaceSetupStatusValue(record.maintenance_last_status),
    maintenanceLastRunAt: nullableString(record.maintenance_last_run_at),
    maintenanceLastExitCode: nullableNumber(record.maintenance_last_exit_code) ?? null,
    maintenanceLastLogPath: nullableString(record.maintenance_last_log_path),
    createdAt: stringValue(record.created_at),
    lastUsedAt: stringValue(record.last_used_at)
  };
}

function approvalFromRow(row: unknown): Approval[] {
  const record = dbRowSchema.parse(row);
  const action = approvalActionSchema.safeParse(record.action);
  const requestHash = nullableString(record.request_hash);
  if (!action.success || !requestHash) return [];
  const resolvedBy = z.enum(["operator", "agent"]).safeParse(record.resolved_by);
  return [{
    id: stringValue(record.id),
    clientId: stringValue(record.client_id),
    sessionId: nullableString(record.session_id),
    workspaceId: nullableString(record.workspace_id),
    action: action.data,
    risk: approvalRiskValue(record.risk),
    request: parseJsonObject(stringValue(record.request_json)),
    requestHash,
    status: approvalStatusValue(record.status),
    reason: stringValue(record.reason),
    expiresAt: stringValue(record.expires_at),
    createdAt: stringValue(record.created_at),
    resolvedAt: nullableString(record.resolved_at),
    resolvedBy: resolvedBy.success ? resolvedBy.data : undefined,
    usedAt: nullableString(record.used_at),
    rule: nullableString(record.rule),
    agentName: nullableString(record.agent_name)
  }];
}

function processFromRow(row: unknown): ManagedProcess {
  const record = dbRowSchema.parse(row);
  return {
    id: stringValue(record.id),
    workspaceId: stringValue(record.workspace_id),
    cmd: stringValue(record.cmd),
    cwd: stringValue(record.cwd),
    status: managedProcessStatusValue(record.status),
    startedAt: stringValue(record.started_at),
    endedAt: nullableString(record.ended_at),
    exitCode: typeof record.exit_code === "number" ? record.exit_code : null,
    logPath: stringValue(record.log_path),
    agentId: nullableString(record.agent_id),
    owner: nullableString(record.owner)
  };
}

function previewFromRow(row: unknown): Preview {
  const record = dbRowSchema.parse(row);
  return {
    id: stringValue(record.id),
    workspaceId: stringValue(record.workspace_id),
    port: numberValue(record.port),
    host: stringValue(record.host),
    hostPort: numberValue(record.host_port),
    url: stringValue(record.url),
    status: previewStatusValue(record.status),
    createdAt: stringValue(record.created_at),
    closedAt: nullableString(record.closed_at)
  };
}

function githubRepoSourceFromRow(row: unknown): GitHubRepoSource {
  const record = dbRowSchema.parse(row);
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
    visibility: githubVisibilityValue(record.visibility),
    status: githubRepoSourceStatusValue(record.status),
    createdAt: stringValue(record.created_at),
    updatedAt: stringValue(record.updated_at),
    lastFetchedAt: nullableString(record.last_fetched_at),
    lastError: nullableString(record.last_error)
  };
}

function gitWorkspaceSourceFromRow(row: unknown): GitWorkspaceSource {
  const record = dbRowSchema.parse(row);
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
  const record = dbRowSchema.parse(row);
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
    paths: parseStringArray(stringValue(record.paths_json) || "[]"),
    status: pullRequestDraftStatusValue(record.status),
    createdBy: pullRequestDraftCreatedByValue(record.created_by),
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

function runtimeProviderValue(value: unknown): RuntimeProviderName {
  return runtimeProviderNameSchema.catch("docker").parse(stringValue(value));
}

const legacyPermissionModes: Record<string, PermissionMode> = { sandboxed: "workspace-write", limited: "workspace-write", full: "full-access" };

function permissionModeValue(value: unknown): PermissionMode | undefined {
  const raw = nullableString(value);
  if (raw && Object.hasOwn(legacyPermissionModes, raw)) return legacyPermissionModes[raw];
  const parsed = permissionModeSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

function approvalModeValue(value: unknown): ApprovalMode | undefined {
  const parsed = approvalModeSchema.safeParse(nullableString(value));
  return parsed.success ? parsed.data : undefined;
}

function workspaceStatusValue(value: unknown): WorkspaceStatus {
  return workspaceStatusSchema.catch("created").parse(stringValue(value));
}

function networkPolicyValue(value: unknown): Workspace["networkPolicy"] {
  return workspaceNetworkPolicySchema.catch("open").parse(stringValue(value));
}

function setupCacheStatusValue(value: unknown): Workspace["setupCacheStatus"] {
  const parsed = setupCacheStatusSchema.safeParse(nullableString(value));
  return parsed.success ? parsed.data : undefined;
}

function workspaceSetupStatusValue(value: unknown): WorkspaceSetupStatus | undefined {
  const parsed = workspaceSetupStatusSchema.safeParse(nullableString(value));
  return parsed.success ? parsed.data : undefined;
}

function approvalRiskValue(value: unknown): Approval["risk"] {
  return approvalRiskSchema.catch("medium").parse(stringValue(value));
}

function approvalStatusValue(value: unknown): ApprovalStatus {
  return approvalStatusSchema.catch("pending").parse(stringValue(value));
}

function managedProcessStatusValue(value: unknown): ManagedProcessStatus {
  return managedProcessStatusSchema.catch("unknown").parse(stringValue(value));
}

function previewStatusValue(value: unknown): Preview["status"] {
  return previewStatusSchema.catch("closed").parse(stringValue(value));
}

function githubVisibilityValue(value: unknown): GitHubRepoSource["visibility"] {
  return githubVisibilitySchema.catch("unknown").parse(nullableString(value) ?? "unknown");
}

function githubRepoSourceStatusValue(value: unknown): GitHubRepoSource["status"] {
  return githubRepoSourceStatusSchema.catch("error").parse(stringValue(value));
}

function pullRequestDraftStatusValue(value: unknown): PullRequestDraft["status"] {
  return pullRequestDraftStatusSchema.catch("draft").parse(stringValue(value));
}

function pullRequestDraftCreatedByValue(value: unknown): PullRequestDraft["createdBy"] {
  return pullRequestDraftCreatedBySchema.catch("agent").parse(stringValue(value));
}

function parseJsonObject(raw: string): JsonObject {
  try {
    const parsed: unknown = JSON.parse(raw || "{}");
    return isJsonObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function bypassGrantValue(raw: string | undefined): BypassGrant | undefined {
  if (!raw) return undefined;
  const parsed = bypassGrantSchema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : undefined;
}

const bypassGrantSchema = z.object({ since: z.string(), until: z.string().optional() });

function optionalStringArray(raw: string | undefined): string[] | undefined {
  const values = parseStringArray(raw);
  return values.length ? values : undefined;
}

function parseStringArray(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null) return true;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.every(isJsonValue);
  return isJsonObject(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value).every((item) => item === undefined || isJsonValue(item));
}

function parseStringRecord(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  } catch {
    return {};
  }
}
