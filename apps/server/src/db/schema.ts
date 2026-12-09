// SPDX-License-Identifier: Apache-2.0
export const sqliteSchema = `
create table if not exists users (
  id text primary key,
  email text,
  name text not null,
  created_at text not null
);

create table if not exists clients (
  id text primary key,
  name text not null,
  type text not null,
  oauth_client_id text,
  oauth_client_secret_hash text,
  redirect_uris text not null default '[]',
  created_at text not null,
  revoked_at text
);

create table if not exists projects (
  id text primary key,
  owner_id text,
  name text not null,
  slug text not null unique,
  created_at text not null,
  archived_at text
);

create table if not exists workspaces (
  id text primary key,
  project_id text not null,
  name text not null,
  slug text not null,
  runtime_provider text not null,
  root_path text not null,
  repo_path text not null,
  status text not null,
  network_policy text not null,
  device_access_mode text,
  approval_mode text,
  folder_path text,
  readable_dirs_json text,
  writable_dirs_json text,
  bypass_json text,
  restrict_reads integer,
  runtime_image text,
  runtime_env_json text,
  container_name text,
  network_name text,
  setup_script text,
  setup_script_enabled integer not null default 0,
  maintenance_script text,
  maintenance_script_enabled integer not null default 0,
  maintenance_failure_policy text,
  setup_package_presets_json text,
  setup_packages_json text,
  setup_secret_names_json text,
  setup_cache_enabled integer not null default 1,
  setup_cache_image text,
  setup_cache_created_at text,
  setup_cache_status text,
  setup_cache_stale_reason text,
  setup_cache_fingerprint text,
  runtime_profile_applied_fingerprint text,
  setup_last_status text,
  setup_last_run_at text,
  setup_last_exit_code integer,
  setup_last_log_path text,
  maintenance_last_status text,
  maintenance_last_run_at text,
  maintenance_last_exit_code integer,
  maintenance_last_log_path text,
  created_at text not null,
  last_used_at text not null
);

create table if not exists approvals (
  id text primary key,
  client_id text,
  workspace_id text,
  action text not null,
  risk text not null,
  session_id text,
  request_json text not null,
  request_hash text,
  status text not null,
  reason text not null,
  expires_at text not null,
  created_at text not null,
  resolved_at text,
  resolved_by text,
  used_at text,
  rule text,
  agent_name text
);

create table if not exists processes (
  id text primary key,
  workspace_id text not null,
  cmd text not null,
  cwd text not null,
  status text not null,
  risk text not null,
  started_at text not null,
  ended_at text,
  exit_code integer,
  log_path text not null
);

create table if not exists agents (
  id text primary key,
  client_name text,
  client_version text,
  client_id text,
  workspace_id text,
  started_at text not null,
  last_active_at text not null,
  files_json text not null default '[]'
);

create table if not exists apps (
  client_id text primary key,
  name text,
  first_seen text not null,
  last_seen text not null,
  workspace_ids_json text
);

create table if not exists previews (
  id text primary key,
  workspace_id text not null,
  port integer not null,
  host text not null,
  host_port integer not null,
  url text not null,
  status text not null,
  created_at text not null,
  closed_at text
);

create table if not exists github_repo_sources (
  id text primary key,
  provider text not null,
  owner text not null,
  repo text not null,
  full_name text not null unique,
  clone_url text not null,
  html_url text not null,
  default_branch text not null,
  target_branch text not null,
  installation_id text,
  visibility text,
  status text not null,
  created_at text not null,
  updated_at text not null,
  last_fetched_at text,
  last_error text
);

create table if not exists git_workspace_sources (
  workspace_id text primary key,
  repo_source_id text not null,
  target_branch text not null,
  work_branch text not null,
  base_sha text not null,
  source_head_sha text not null,
  mirror_path text not null,
  prepared_at text not null,
  last_fetched_at text
);

create table if not exists pull_request_drafts (
  id text primary key,
  workspace_id text not null,
  title text not null,
  description text not null,
  branch_name text not null,
  target_branch text not null,
  base_sha text not null,
  work_ref text,
  source_repo text,
  diff_path text not null,
  paths_json text not null,
  status text not null,
  created_by text not null,
  created_at text not null,
  updated_at text not null,
  published_at text,
  published_url text,
  published_number integer,
  published_branch text,
  published_head_sha text
);

create table if not exists audit_logs (
  id text primary key,
  timestamp text not null,
  user_id text,
  client_id text,
  project_id text,
  workspace_id text,
  tool text not null,
  args_hash text not null,
  risk text not null,
  result text not null,
  error text,
  approval_id text
);

create table if not exists runtime_settings (
  key text primary key,
  value text
);

create table if not exists oauth_models (
  model text not null,
  id text not null,
  payload_json text not null,
  expires_at integer,
  primary key (model, id)
);

create table if not exists oauth_model_indexes (
  kind text not null,
  value text not null,
  model text not null,
  id text not null,
  expires_at integer,
  primary key (kind, value, model, id)
);
`;

// Columns added after the first release. create table if not exists skips them on old databases.
export const addedColumns: Array<[table: string, column: string, type: string]> = [
  ["workspaces", "device_access_mode", "text"],
  ["workspaces", "approval_mode", "text"],
  ["workspaces", "folder_path", "text"],
  ["workspaces", "readable_dirs_json", "text"],
  ["workspaces", "writable_dirs_json", "text"],
  ["workspaces", "bypass_json", "text"],
  ["workspaces", "restrict_reads", "integer"],
  ["approvals", "session_id", "text"],
  ["approvals", "request_hash", "text"],
  ["approvals", "resolved_by", "text"],
  ["approvals", "used_at", "text"],
  ["approvals", "rule", "text"],
  ["approvals", "agent_name", "text"],
  ["processes", "agent_id", "text"],
  ["processes", "owner", "text"]
];
