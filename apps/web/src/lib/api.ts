// SPDX-License-Identifier: Apache-2.0
import { hc, type ClientResponse, type InferResponseType } from "hono/client";
import type { SuccessStatusCode } from "hono/utils/http-status";
import type { DashboardApi } from "@vynodea/server/admin-api";

export const api = hc<DashboardApi>("/");

type DashboardRoutes = typeof api.api;
type WorkspaceRoutes = DashboardRoutes["workspaces"][":id"];
type GithubRepoRoutes = DashboardRoutes["github"]["repos"][":fullName"];

export type RuntimeSummary = InferResponseType<DashboardRoutes["status"]["$get"], 200>;
export type DashboardConfig = InferResponseType<DashboardRoutes["config"]["$get"], 200>;
export type RuntimeConfig = DashboardConfig;
export type GeneralConfig = InferResponseType<DashboardRoutes["config"]["general"]["$get"], 200>;
export type CloudProfile = InferResponseType<DashboardRoutes["cloud"]["profile"]["$get"], 200>;
export type Workspace = InferResponseType<DashboardRoutes["workspaces"]["$get"], 200>[number];
export type WorkspaceService = InferResponseType<DashboardRoutes["services"]["$get"], 200>[number];
export type WorkspaceProcess = InferResponseType<DashboardRoutes["processes"]["$get"], 200>[number];
export type PrDraft = InferResponseType<DashboardRoutes["pr-drafts"]["$get"], 200>[number];
export type GitHubStatus = InferResponseType<DashboardRoutes["github"]["status"]["$get"], 200>;
export type GitHubRepo = InferResponseType<DashboardRoutes["github"]["repos"]["$get"], 200>[number];
export type App = InferResponseType<DashboardRoutes["apps"]["$get"], 200>[number];
export type Approval = InferResponseType<DashboardRoutes["approvals"]["$get"], 200>[number];
export type AuditEntry = InferResponseType<DashboardRoutes["audit"]["$get"], 200>[number];
export type RuntimeImagePreset = InferResponseType<DashboardRoutes["runtime-image-presets"]["$get"], 200>[number];
export type RuntimeProviderCapability = InferResponseType<DashboardRoutes["runtime-capabilities"]["$get"], 200>[number];
export type SetupPackagePreset = InferResponseType<DashboardRoutes["setup-package-presets"]["$get"], 200>[number];
export type SetupScriptTemplate = InferResponseType<DashboardRoutes["setup-script-templates"]["$get"], 200>[number];
export type SetupCache = InferResponseType<DashboardRoutes["setup-caches"]["$get"], 200>[number];
export type RuntimeOrphanResources = InferResponseType<DashboardRoutes["runtime-orphans"]["$get"], 200>;
export type RuntimeOrphanResource = RuntimeOrphanResources["resources"][number];
export type PreviewRecord = InferResponseType<DashboardRoutes["previews"]["$get"], 200>[number];
export type WorkspaceTask = InferResponseType<WorkspaceRoutes["tasks"]["$get"], 200>[number];
export type WorkspaceAgent = InferResponseType<WorkspaceRoutes["agents"]["$get"], 200>[number];
export type WorkspaceFilesResponse = InferResponseType<WorkspaceRoutes["files"]["$get"], 200>;
export type WorkspaceFileEntry = Extract<WorkspaceFilesResponse, { type: "directory" }>["entries"][number];
export type ExecResult = InferResponseType<WorkspaceRoutes["dependencies"]["install"]["$post"], 200>;
export type GitBranchResponse = InferResponseType<WorkspaceRoutes["git-branch"]["$get"], 200>;
export type WorkspaceLogResponse = InferResponseType<WorkspaceRoutes["setup"]["log"]["$get"], 200>;
export type DependencyDetection = InferResponseType<WorkspaceRoutes["dependencies"]["$get"], 200>;
export type GitHubBranchesResponse = InferResponseType<GithubRepoRoutes["branches"]["$get"], 200>;
export type WorkspaceSecret = InferResponseType<WorkspaceRoutes["secrets"]["$get"], 200>[number];
export type SetupDoctor = InferResponseType<WorkspaceRoutes["setup"]["doctor"]["$get"], 200>;
export type SourceStatus = InferResponseType<WorkspaceRoutes["source-status"]["$get"], 200>;
export type WorkspaceAccess = InferResponseType<WorkspaceRoutes["access"]["$get"], 200>;
export type WorkspaceCheckpoint = InferResponseType<WorkspaceRoutes["checkpoints"]["$get"], 200>[number];
export type PermissionRule = InferResponseType<DashboardRoutes["permissions"]["rules"]["$get"], 200>[number];
export type GitStash = InferResponseType<WorkspaceRoutes["git-stashes"]["$get"], 200>[number];
export type PrDraftDetail = InferResponseType<DashboardRoutes["pr-drafts"][":id"]["$get"], 200>;

type SuccessBody<R> = R extends ClientResponse<infer T, infer S, infer _F> ? (S extends SuccessStatusCode ? T : never) : never;

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function apiErrorFrom(res: { json: () => Promise<unknown>; status: number }): Promise<ApiError> {
  let message = `HTTP ${res.status}`;
  try {
    const body = await res.json();
    if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string") message = body.error;
  } catch {
    // non-JSON error body
  }
  if (res.status === 401) window.dispatchEvent(new Event("vynodea:unauthorized"));
  return new ApiError(message, res.status);
}

export async function apiJson<R extends ClientResponse<unknown>>(promise: Promise<R>): Promise<SuccessBody<R>> {
  const res = await promise;
  if (!res.ok) throw await apiErrorFrom(res);
  return res.json() as Promise<SuccessBody<R>>;
}

export async function apiText(
  promise: Promise<{ text: () => Promise<string>; json: () => Promise<unknown>; ok: boolean; status: number }>
): Promise<string> {
  const res = await promise;
  if (!res.ok) throw await apiErrorFrom(res);
  return res.text();
}
