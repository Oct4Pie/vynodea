PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE users (
  id text primary key,
  email text,
  name text not null,
  created_at text not null
);
CREATE TABLE clients (
  id text primary key,
  name text not null,
  type text not null,
  oauth_client_id text,
  oauth_client_secret_hash text,
  redirect_uris text not null default '[]',
  created_at text not null,
  revoked_at text
);
CREATE TABLE projects (
  id text primary key,
  owner_id text,
  name text not null,
  slug text not null unique,
  created_at text not null,
  archived_at text
);
INSERT INTO projects VALUES('proj_dff14b10849e479d',NULL,'demo','demo','2026-12-09T02:24:24.205Z',NULL);
CREATE TABLE workspaces (
  id text primary key,
  project_id text not null,
  name text not null,
  slug text not null,
  runtime_provider text not null,
  root_path text not null,
  repo_path text not null,
  status text not null,
  network_policy text not null,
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
INSERT INTO workspaces VALUES('ws_61bd131437874385','proj_dff14b10849e479d','demo','demo','docker','/tmp/vynodea-0.1.2/workspaces/ws_61bd131437874385','/tmp/vynodea-0.1.2/workspaces/ws_61bd131437874385/repo','created','dev',NULL,'{}','vynodea_ws_61bd131437874385_dev','vynodea_ws_61bd131437874385',NULL,0,NULL,0,NULL,'[]','[]','[]',1,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'2026-12-09T02:24:24.205Z','2026-12-09T02:24:24.205Z');
CREATE TABLE approvals (
  id text primary key,
  client_id text,
  workspace_id text,
  action text not null,
  risk text not null,
  request_json text not null,
  status text not null,
  reason text not null,
  expires_at text not null,
  created_at text not null,
  resolved_at text
);
CREATE TABLE processes (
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
CREATE TABLE previews (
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
CREATE TABLE github_repo_sources (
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
CREATE TABLE git_workspace_sources (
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
CREATE TABLE pull_request_drafts (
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
CREATE TABLE audit_logs (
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
CREATE TABLE runtime_settings (
  key text primary key,
  value text
);
CREATE TABLE oauth_models (
  model text not null,
  id text not null,
  payload_json text not null,
  expires_at integer,
  primary key (model, id)
);
CREATE TABLE oauth_model_indexes (
  kind text not null,
  value text not null,
  model text not null,
  id text not null,
  expires_at integer,
  primary key (kind, value, model, id)
);
COMMIT;
