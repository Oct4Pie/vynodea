// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { GitHubRepoSource, PullRequestDraft } from "@vynodea/shared";
import type { RuntimeConfig } from "../config.js";
import type { RuntimeController } from "../runtime/runtimeController.js";

export type CloudGithubTokenPurpose = "clone" | "pull_request";

export interface DashboardCloudProfile {
  name: string;
  controlUrl: string;
  publicUrl: string;
  mcpUrl: string;
  registerUrl: string;
  connectorToken: string;
  createdAt: string;
  updatedAt: string;
}

export interface DashboardCloudGithubConfig {
  configured: boolean;
  state: "not_connected" | "not_configured" | "not_linked" | "linked";
  profileName?: string;
  controlUrl?: string;
  publicUrl?: string;
  mcpUrl?: string;
  installUrl?: string;
  linkExistingUrl?: string;
  githubAppUrl?: string;
  installationCount: number;
  repositoryCount: number;
  canSyncRepositories: boolean;
  canCreatePullRequests: boolean;
  message?: string;
  primaryAction?: DashboardRemoteGithubAction;
  secondaryActions: DashboardRemoteGithubAction[];
  error?: string;
}

export interface DashboardRemoteGithubAction {
  kind: "install" | "link_existing";
  label: string;
  href: string;
}

export type DashboardGithubAction =
  | {
  kind: "open_url";
  label: string;
  href: string;
  enabled: true;
  variant: "primary" | "secondary";
}
  | {
  kind: "sync_installed_repositories";
  label: string;
  enabled: boolean;
  disabledReason?: string;
  variant: "primary" | "secondary";
};

export type DashboardGithubProvider = "local" | "vynodea_remote" | "none";
export type DashboardGithubState = "local_ready" | "local_incomplete" | "remote_ready" | "remote_not_linked" | "remote_unavailable" | "not_configured";

export interface CloudGithubRepository {
  fullName: string;
  cloneUrl?: string;
  defaultBranch?: string;
  installationId: string;
  private?: boolean;
  htmlUrl?: string;
}

interface CloudApiErrorBody {
  error?: string;
}

const dashboardCloudProfileSchema = z.object({
  name: z.string(),
  controlUrl: z.string(),
  publicUrl: z.string(),
  mcpUrl: z.string(),
  registerUrl: z.string(),
  connectorToken: z.string(),
  createdAt: z.string(),
  updatedAt: z.string()
});

const dashboardCloudStoreSchema = z.object({
  current: z.string().optional(),
  profiles: z.record(dashboardCloudProfileSchema).default({})
});

const cloudApiErrorBodySchema = z.object({
  error: z.string().optional()
});

const cloudGithubRepositorySchema = z.object({
  fullName: z.string(),
  cloneUrl: z.string().optional(),
  defaultBranch: z.string().optional(),
  installationId: z.string(),
  private: z.boolean().optional(),
  htmlUrl: z.string().optional()
});

const cloudGithubRepositoriesResponseSchema = cloudApiErrorBodySchema.extend({
  repositories: z.array(cloudGithubRepositorySchema).optional()
});

const cloudGithubTokenResponseSchema = cloudApiErrorBodySchema.extend({
  token: z.string().optional()
});

const cloudGithubActionSchema = z.object({
  kind: z.enum(["install", "link_existing"]),
  label: z.string(),
  href: z.string()
});

const cloudGithubStatusResponseSchema = cloudApiErrorBodySchema.extend({
  provider: z.literal("vynodea_remote").optional(),
  configured: z.boolean().optional(),
  state: z.enum(["not_configured", "not_linked", "linked"]).optional(),
  installationCount: z.number().int().nonnegative().optional(),
  repositoryCount: z.number().int().nonnegative().optional(),
  canSyncRepositories: z.boolean().optional(),
  canCreatePullRequests: z.boolean().optional(),
  message: z.string().optional(),
  installUrl: z.string().optional(),
  linkExistingUrl: z.string().optional(),
  appUrl: z.string().optional(),
  primaryAction: cloudGithubActionSchema.optional(),
  secondaryActions: z.array(cloudGithubActionSchema).optional()
});

type DashboardCloudStore = z.infer<typeof dashboardCloudStoreSchema>;

export async function loadSavedCloudProfile(config: RuntimeConfig): Promise<DashboardCloudProfile | undefined> {
  try {
    const store = dashboardCloudStoreSchema.parse(JSON.parse(await fs.readFile(path.join(config.dataDir, "cloud.json"), "utf8")));
    const current = store.current && store.profiles[store.current] ? store.current : Object.keys(store.profiles)[0];
    return current ? store.profiles[current] : undefined;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

export async function saveCloudProfile(config: RuntimeConfig, profile: DashboardCloudProfile): Promise<void> {
  const target = path.join(config.dataDir, "cloud.json");
  let store: DashboardCloudStore = { profiles: {} };
  try {
    store = dashboardCloudStoreSchema.parse(JSON.parse(await fs.readFile(target, "utf8")));
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) throw error;
  }
  const existing = store.profiles[profile.name];
  store.current = profile.name;
  store.profiles[profile.name] = {
    ...profile,
    createdAt: existing?.createdAt ?? profile.createdAt,
    updatedAt: new Date().toISOString()
  };
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await fs.writeFile(target, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
}

export function combineGithubStatus(
  status: Awaited<ReturnType<RuntimeController["githubStatus"]>>,
  cloud: DashboardCloudGithubConfig,
  repos: GitHubRepoSource[]
): Awaited<ReturnType<RuntimeController["githubStatus"]>> & {
  remote: DashboardCloudGithubConfig;
  githubAppProvider: DashboardGithubProvider;
  githubAppState: DashboardGithubState;
  githubStatusLabel: string;
  githubStatusVariant: "success" | "warning" | "secondary";
  githubStatusDescription: string;
  githubPrDescription: string;
  githubActions: DashboardGithubAction[];
} {
  const localSelected = status.localConfigPresent || status.appConfigured || status.canSyncInstalledRepositories;
  const localCanSync = status.canSyncInstalledRepositories;
  const remoteCanSync = !localSelected && cloud.configured && cloud.canSyncRepositories;
  const cloudCanPublish = remoteCanSync && (cloud.canCreatePullRequests || repos.some((repo) => Boolean(repo.installationId)));
  const provider: DashboardGithubProvider = localSelected ? "local" : cloud.configured ? "vynodea_remote" : "none";
  const unavailableReason = localSelected
    ? status.syncInstalledRepositoriesUnavailableReason
    : cloud.message ?? cloud.error ?? status.syncInstalledRepositoriesUnavailableReason;
  const githubAppState = githubState({ localSelected, localCanSync, remoteConfigured: cloud.configured, remoteCanSync, remoteState: cloud.state });
  const statusLabel = githubStatusLabel(githubAppState);
  const statusDescription = githubStatusDescription(githubAppState, status.mode, cloud);
  const prDescription = githubPrDescription(githubAppState, cloudCanPublish || (localSelected && status.createsRemotePr));
  return {
    ...status,
    mode: remoteCanSync ? "vynodea_remote" : status.mode,
    createsRemotePr: localSelected ? status.createsRemotePr : status.createsRemotePr || cloudCanPublish,
    appConfigured: localSelected ? status.appConfigured : status.appConfigured || cloudCanPublish,
    canSyncInstalledRepositories: localCanSync || remoteCanSync,
    syncInstalledRepositoriesUnavailableReason:
      localCanSync || remoteCanSync
        ? undefined
        : unavailableReason,
    installUrl: localSelected ? status.installUrl : status.installUrl ?? cloud.installUrl,
    remote: cloud,
    githubAppProvider: provider,
    githubAppState,
    githubStatusLabel: statusLabel,
    githubStatusVariant: githubStatusVariant(githubAppState),
    githubStatusDescription: statusDescription,
    githubPrDescription: prDescription,
    githubActions: githubActions({ status, cloud, localSelected, localCanSync, remoteCanSync, unavailableReason })
  };
}

export async function cloudGithubConfig(config: RuntimeConfig): Promise<DashboardCloudGithubConfig> {
  try {
    const profile = await loadSavedCloudProfile(config);
    if (!profile) {
      return {
        configured: false,
        state: "not_connected",
        installationCount: 0,
        repositoryCount: 0,
        canSyncRepositories: false,
        canCreatePullRequests: false,
        message: "This machine is not connected to Vynodea Remote yet.",
        secondaryActions: [],
        error: "This machine is not connected to Vynodea Remote yet."
      };
    }
    const remoteStatus = await cloudGithubStatus(profile);
    return {
      configured: true,
      state: remoteStatus.state,
      profileName: profile.name,
      controlUrl: profile.controlUrl,
      publicUrl: profile.publicUrl,
      mcpUrl: profile.mcpUrl,
      installUrl: remoteStatus.installUrl ?? cloudGithubInstallUrl(profile),
      linkExistingUrl: remoteStatus.linkExistingUrl,
      githubAppUrl: remoteStatus.appUrl ?? "https://github.com/apps/vynodea/installations/new",
      installationCount: remoteStatus.installationCount,
      repositoryCount: remoteStatus.repositoryCount,
      canSyncRepositories: remoteStatus.canSyncRepositories,
      canCreatePullRequests: remoteStatus.canCreatePullRequests,
      message: remoteStatus.message,
      primaryAction: remoteStatus.primaryAction,
      secondaryActions: remoteStatus.secondaryActions
    };
  } catch (error) {
    return {
      configured: false,
      state: "not_connected",
      installationCount: 0,
      repositoryCount: 0,
      canSyncRepositories: false,
      canCreatePullRequests: false,
      secondaryActions: [],
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

function githubState(input: {
  localSelected: boolean;
  localCanSync: boolean;
  remoteConfigured: boolean;
  remoteCanSync: boolean;
  remoteState: DashboardCloudGithubConfig["state"];
}): DashboardGithubState {
  if (input.localSelected) return input.localCanSync ? "local_ready" : "local_incomplete";
  if (input.remoteCanSync) return "remote_ready";
  if (input.remoteConfigured && input.remoteState === "not_linked") return "remote_not_linked";
  if (input.remoteConfigured) return "remote_unavailable";
  return "not_configured";
}

function githubStatusLabel(state: DashboardGithubState): string {
  switch (state) {
    case "local_ready":
      return "Configured";
    case "local_incomplete":
      return "Local config incomplete";
    case "remote_ready":
      return "Remote ready";
    case "remote_not_linked":
      return "Link required";
    case "remote_unavailable":
      return "Remote unavailable";
    case "not_configured":
      return "Not configured";
  }
}

function githubStatusVariant(state: DashboardGithubState): "success" | "warning" | "secondary" {
  switch (state) {
    case "local_ready":
    case "remote_ready":
      return "success";
    case "local_incomplete":
    case "remote_not_linked":
    case "remote_unavailable":
      return "warning";
    case "not_configured":
      return "secondary";
  }
}

function githubStatusDescription(state: DashboardGithubState, mode: string, remote: DashboardCloudGithubConfig): string {
  switch (state) {
    case "local_ready":
      return `Connected — mode: ${mode}`;
    case "local_incomplete":
      return "Local GitHub App settings are present but incomplete. Local settings override Vynodea Remote.";
    case "remote_ready":
      return remote.message ?? "Vynodea Remote GitHub App is linked to this Remote account.";
    case "remote_not_linked":
      return remote.message ?? "Vynodea Remote is connected, but no GitHub App installation is linked to this Remote account.";
    case "remote_unavailable":
      return remote.message ?? remote.error ?? "Vynodea Remote GitHub status is unavailable.";
    case "not_configured":
      return "Install a GitHub App to create pull requests and sync branches from this runtime.";
  }
}

function githubPrDescription(state: DashboardGithubState, createsRemotePr: boolean): string {
  if (createsRemotePr) return "PRs will be created directly on GitHub.";
  if (state === "remote_not_linked") return "Link the Vynodea Remote GitHub App to push PRs to GitHub.";
  if (state === "local_incomplete") return "Complete the local GitHub App settings to push PRs to GitHub.";
  return "Configure a GitHub App to push PRs to GitHub.com.";
}

function githubActions(input: {
  status: Awaited<ReturnType<RuntimeController["githubStatus"]>>;
  cloud: DashboardCloudGithubConfig;
  localSelected: boolean;
  localCanSync: boolean;
  remoteCanSync: boolean;
  unavailableReason?: string;
}): DashboardGithubAction[] {
  if (input.localSelected) {
    const actions: DashboardGithubAction[] = [];
    if (input.status.installUrl) {
      actions.push({
        kind: "open_url",
        label: "Install GitHub App",
        href: input.status.installUrl,
        enabled: true,
        variant: "primary"
      });
    }
    actions.push({
      kind: "sync_installed_repositories",
      label: "Sync installed repositories",
      enabled: input.localCanSync,
      disabledReason: input.status.syncInstalledRepositoriesUnavailableReason,
      variant: input.status.installUrl ? "secondary" : "primary"
    });
    return actions;
  }
  if (input.cloud.configured) {
    if (input.remoteCanSync) {
      return [
        {
          kind: "sync_installed_repositories",
          label: "Sync installed repositories",
          enabled: true,
          variant: "primary"
        }
      ];
    }
    return [
      remoteAction(input.cloud.primaryAction, "primary"),
      ...input.cloud.secondaryActions.map((action) => remoteAction(action, "secondary"))
    ].filter(isDashboardGithubAction);
  }
  return [
    {
      kind: "sync_installed_repositories",
      label: "Sync installed repositories",
      enabled: false,
      disabledReason: input.unavailableReason,
      variant: "secondary"
    }
  ];
}

function remoteAction(action: DashboardRemoteGithubAction | undefined, variant: DashboardGithubAction["variant"]): DashboardGithubAction | undefined {
  if (!action) return undefined;
  return {
    kind: "open_url",
    label: action.label,
    href: action.href,
    enabled: true,
    variant
  };
}

function isDashboardGithubAction(action: DashboardGithubAction | undefined): action is DashboardGithubAction {
  return Boolean(action);
}

export async function cloudGithubStatus(profile: DashboardCloudProfile): Promise<{
  state: "not_configured" | "not_linked" | "linked";
  installationCount: number;
  repositoryCount: number;
  canSyncRepositories: boolean;
  canCreatePullRequests: boolean;
  message?: string;
  installUrl?: string;
  linkExistingUrl?: string;
  appUrl?: string;
  primaryAction?: DashboardRemoteGithubAction;
  secondaryActions: DashboardRemoteGithubAction[];
}> {
  const slug = runtimeSlugFromPublicUrl(profile.publicUrl);
  if (!slug) throw new Error(`Could not infer the runtime slug from ${profile.publicUrl}. Run \`vynodea remote login\` again.`);
  const url = new URL(`/api/connectors/${encodeURIComponent(slug)}/github/status`, profile.controlUrl);
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${profile.connectorToken}` },
    signal: AbortSignal.timeout(10_000)
  });
  const body = await responseJson(response, cloudGithubStatusResponseSchema, {});
  if (!response.ok) throw new Error(cloudApiError(response, body, "Could not check GitHub status from Vynodea Remote."));
  return {
    state: body.state ?? "not_configured",
    installationCount: body.installationCount ?? 0,
    repositoryCount: body.repositoryCount ?? 0,
    canSyncRepositories: body.canSyncRepositories === true,
    canCreatePullRequests: body.canCreatePullRequests === true,
    message: body.message,
    installUrl: body.installUrl,
    linkExistingUrl: body.linkExistingUrl,
    appUrl: body.appUrl,
    primaryAction: body.primaryAction,
    secondaryActions: body.secondaryActions ?? []
  };
}

export async function listCloudGithubRepositories(config: RuntimeConfig): Promise<Array<CloudGithubRepository & { source: "vynodea-remote" }> | undefined> {
  const profile = await loadSavedCloudProfile(config);
  if (!profile) return undefined;
  const slug = runtimeSlugFromPublicUrl(profile.publicUrl);
  if (!slug) throw new Error(`Could not infer the runtime slug from ${profile.publicUrl}. Run \`vynodea remote login\` again.`);
  const url = new URL(`/api/connectors/${encodeURIComponent(slug)}/github/repositories`, profile.controlUrl);
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${profile.connectorToken}` },
    signal: AbortSignal.timeout(10_000)
  });
  const body = await responseJson(response, cloudGithubRepositoriesResponseSchema, {});
  if (!response.ok) throw new Error(cloudApiError(response, body, "Could not check repositories from the Vynodea GitHub App."));
  return (body.repositories ?? []).map(cloudGithubRepoFromCloud);
}

export async function cloudGithubTokenForPrDraft(config: RuntimeConfig, controller: RuntimeController, draftId: string): Promise<string | undefined> {
  const draft = await controller.getPullRequestDraft({ draftId });
  const repo = await findGithubRepoSourceForDraft(controller, draft);
  return repo ? cloudGithubTokenForRepo(config, repo, "pull_request") : undefined;
}

export async function cloudGithubTokenForWorkspace(config: RuntimeConfig, controller: RuntimeController, workspaceId: string): Promise<string | undefined> {
  const repo = await findGithubRepoSourceForWorkspace(controller, workspaceId);
  return repo ? cloudGithubTokenForRepo(config, repo, "clone") : undefined;
}

export async function cloudGithubTokenForRepo(config: RuntimeConfig, repoSource: GitHubRepoSource, purpose: CloudGithubTokenPurpose): Promise<string | undefined> {
  if (!repoSource.installationId) return undefined;
  const profile = await loadSavedCloudProfile(config);
  if (!profile) return undefined;
  const slug = runtimeSlugFromPublicUrl(profile.publicUrl);
  if (!slug) throw new Error(`Could not infer the runtime slug from ${profile.publicUrl}. Run \`vynodea remote login\` again.`);
  const url = new URL(`/api/connectors/${encodeURIComponent(slug)}/github/installations/${encodeURIComponent(repoSource.installationId)}/access-token`, profile.controlUrl);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${profile.connectorToken}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({ fullName: repoSource.fullName, purpose }),
    signal: AbortSignal.timeout(10_000)
  });
  const body = await responseJson(response, cloudGithubTokenResponseSchema, {});
  if (response.status === 403 || response.status === 404) return undefined;
  if (!response.ok || typeof body.token !== "string") throw new Error(cloudApiError(response, body, `Could not create a GitHub token for ${repoSource.fullName}.`));
  return body.token;
}

export async function findGithubRepoSource(controller: RuntimeController, repoSourceId: string): Promise<GitHubRepoSource> {
  const repo = (await controller.listGithubRepositories()).find((item) => item.id === repoSourceId);
  if (!repo) throw new Error("GitHub repo source not found.");
  return repo;
}

export async function findGithubRepoSourceForWorkspace(controller: RuntimeController, workspaceId: string): Promise<GitHubRepoSource | undefined> {
  const workspace = (await controller.listWorkspaces()).find((item) => item.id === workspaceId);
  const repoSourceId = workspace?.source?.repoSourceId;
  if (!repoSourceId) return undefined;
  return findGithubRepoSource(controller, repoSourceId);
}

export async function findGithubRepoSourceByFullName(controller: RuntimeController, fullName: string): Promise<GitHubRepoSource | undefined> {
  const normalized = fullName.toLowerCase();
  return (await controller.listGithubRepositories()).find((item) => item.fullName.toLowerCase() === normalized);
}

function cloudGithubRepoFromCloud(input: CloudGithubRepository): CloudGithubRepository & { source: "vynodea-remote" } {
  return {
    fullName: input.fullName,
    cloneUrl: input.cloneUrl ?? `https://github.com/${input.fullName}.git`,
    defaultBranch: input.defaultBranch ?? "main",
    installationId: input.installationId,
    private: input.private === true,
    htmlUrl: input.htmlUrl,
    source: "vynodea-remote"
  };
}

async function findGithubRepoSourceForDraft(controller: RuntimeController, draft: PullRequestDraft): Promise<GitHubRepoSource | undefined> {
  const repos = await controller.listGithubRepositories();
  if (draft.sourceRepo) {
    const repo = repos.find((item) => item.fullName.toLowerCase() === draft.sourceRepo?.toLowerCase());
    if (repo) return repo;
  }
  const workspace = (await controller.listWorkspaces()).find((item) => item.id === draft.workspaceId);
  const repoSourceId = workspace?.source?.repoSourceId;
  return repoSourceId ? repos.find((item) => item.id === repoSourceId) : undefined;
}

async function responseJson<T extends CloudApiErrorBody>(response: Response, schema: z.ZodType<T>, fallback: T): Promise<T> {
  const text = await response.text();
  if (!text) return fallback;
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : fallback;
  } catch {
    return schema.parse({ ...fallback, error: text.slice(0, 300) });
  }
}

function cloudApiError(response: Response, body: CloudApiErrorBody, fallback: string): string {
  const detail = typeof body.error === "string" && body.error ? body.error : `HTTP ${response.status}`;
  const recovery = [401, 403, 404].includes(response.status) ? " Reconnect Vynodea Remote from the GitHub screen." : "";
  const normalizedDetail = detail.endsWith(".") ? detail : `${detail}.`;
  return `${fallback} ${normalizedDetail}${recovery}`;
}

function cloudGithubInstallUrl(profile: DashboardCloudProfile): string {
  const url = new URL("/api/github/install/start", profile.controlUrl);
  url.searchParams.set("returnTo", "/");
  return url.href;
}

export function normalizeCloudControlUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" && !isLoopbackHost(url.hostname)) throw new Error("Remote control URL must use HTTPS.");
  return url.origin;
}

function runtimeSlugFromPublicUrl(publicUrl: string): string | undefined {
  try {
    const [label] = new URL(publicUrl).hostname.split(".");
    const slug = label?.endsWith("-rt") ? label.slice(0, -"rt".length - 1) : label?.startsWith("rt-") ? label.slice("rt-".length) : label;
    return slug || undefined;
  } catch {
    return undefined;
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}
