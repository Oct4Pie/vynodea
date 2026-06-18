// SPDX-License-Identifier: Apache-2.0
import { hc, type InferResponseType } from "hono/client";
import type { DashboardApi } from "@vynodea/server/admin-api";

function getAuthToken(): string | null {
  try { return localStorage.getItem("vynodea-auth-token"); } catch { return null; }
}

function authHeaders(): Record<string, string> {
  const token = getAuthToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// Create the built-in fetch wrapper that adds auth
const patchedFetch: typeof fetch = (input, init) => {
  if (typeof input === "string" && input.startsWith("/api/")) {
    const initHeaders = init?.headers instanceof Headers
      ? Object.fromEntries(init.headers.entries())
      : Array.isArray(init?.headers)
        ? Object.fromEntries(init.headers)
        : init?.headers ?? {};
    return fetch(input, {
      ...init,
      headers: { ...initHeaders, ...authHeaders() }
    });
  }
  return fetch(input, init);
};

export const dashboardFetch = patchedFetch;

export const api = hc<DashboardApi>("/", { fetch: patchedFetch });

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

export async function apiJson<T>(
  promise: Promise<{ json: () => Promise<T>; ok: boolean; status: number }>
): Promise<T> {
  const res = await promise;
  if (!res.ok) {
    let errorMessage = `HTTP ${res.status}`;
    try {
      const body: unknown = await res.json();
      if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string") {
        errorMessage = body.error;
      }
    } catch { /* ignore parse error */ }
    throw new Error(errorMessage);
  }
  return res.json();
}

export async function apiText(
  promise: Promise<{ text: () => Promise<string>; ok: boolean; status: number }>
): Promise<string> {
  const res = await promise;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}
