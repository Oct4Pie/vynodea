// SPDX-License-Identifier: Apache-2.0
import { hc, type ClientResponse, type InferResponseType } from "hono/client";
import type { SuccessStatusCode } from "hono/utils/http-status";
import type { DashboardApi } from "@vynodea/server/admin-api";

export const api = hc<DashboardApi>("/");

type DashboardRoutes = typeof api.api;
type WorkspaceRoutes = DashboardRoutes["workspaces"][":id"];
type GithubRepoRoutes = DashboardRoutes["github"]["repos"][":fullName"];

export type RuntimeSummary = InferResponseType<DashboardRoutes["status"]["$get"]>;
export type DashboardConfig = InferResponseType<DashboardRoutes["config"]["$get"]>;
export type RuntimeConfig = DashboardConfig;
export type GeneralConfig = InferResponseType<DashboardRoutes["config"]["general"]["$get"]>;
export type CloudProfile = InferResponseType<DashboardRoutes["cloud"]["profile"]["$get"], 200>;
export type Workspace = InferResponseType<DashboardRoutes["workspaces"]["$get"]>[number];
export type WorkspaceService = InferResponseType<DashboardRoutes["services"]["$get"]>[number];
export type WorkspaceProcess = InferResponseType<DashboardRoutes["processes"]["$get"]>[number];
export type PrDraft = InferResponseType<DashboardRoutes["pr-drafts"]["$get"]>[number];
export type GitHubStatus = InferResponseType<DashboardRoutes["github"]["status"]["$get"]>;
export type GitHubRepo = InferResponseType<DashboardRoutes["github"]["repos"]["$get"]>[number];
export type Approval = InferResponseType<DashboardRoutes["approvals"]["$get"]>[number];
export type AuditEntry = InferResponseType<DashboardRoutes["audit"]["$get"]>[number];
export type RuntimeImagePreset = InferResponseType<DashboardRoutes["runtime-image-presets"]["$get"]>[number];
export type RuntimeProviderCapability = InferResponseType<DashboardRoutes["runtime-capabilities"]["$get"]>[number];
export type SetupPackagePreset = InferResponseType<DashboardRoutes["setup-package-presets"]["$get"]>[number];
export type SetupScriptTemplate = InferResponseType<DashboardRoutes["setup-script-templates"]["$get"]>[number];
export type SetupCache = InferResponseType<DashboardRoutes["setup-caches"]["$get"]>[number];
export type RuntimeOrphanResources = InferResponseType<DashboardRoutes["runtime-orphans"]["$get"]>;
export type RuntimeOrphanResource = RuntimeOrphanResources["resources"][number];
export type PreviewRecord = InferResponseType<DashboardRoutes["previews"]["$get"]>[number];
export type WorkspaceTask = InferResponseType<WorkspaceRoutes["tasks"]["$get"]>[number];
export type WorkspaceFilesResponse = InferResponseType<WorkspaceRoutes["files"]["$get"]>;
export type WorkspaceFileEntry = Extract<WorkspaceFilesResponse, { type: "directory" }>["entries"][number];
export type ExecResult = InferResponseType<WorkspaceRoutes["dependencies"]["install"]["$post"]>;
export type GitBranchResponse = InferResponseType<WorkspaceRoutes["git-branch"]["$get"]>;
export type WorkspaceLogResponse = InferResponseType<WorkspaceRoutes["setup"]["log"]["$get"]>;
export type DependencyDetection = InferResponseType<WorkspaceRoutes["dependencies"]["$get"]>;
export type GitHubBranchesResponse = InferResponseType<GithubRepoRoutes["branches"]["$get"]>;

type SuccessBody<R> = R extends ClientResponse<infer T, infer S, infer _F> ? (S extends SuccessStatusCode ? T : never) : never;

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function apiJson<R extends ClientResponse<unknown>>(promise: Promise<R>): Promise<SuccessBody<R>> {
  const res = await promise;
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const body: unknown = await res.json();
      if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string") message = body.error;
    } catch {
      // non-JSON error body
    }
    if (res.status === 401) window.dispatchEvent(new Event("vynodea:unauthorized"));
    throw new ApiError(message, res.status);
  }
  return res.json() as Promise<SuccessBody<R>>;
}

export async function apiText(
  promise: Promise<{ text: () => Promise<string>; ok: boolean; status: number }>
): Promise<string> {
  const res = await promise;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}
