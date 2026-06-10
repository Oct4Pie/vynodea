// SPDX-License-Identifier: Apache-2.0
import { fetchText } from "./api.js";
import { formString } from "./dom.js";
import type { LoadingTarget } from "./types.js";

export interface WorkspaceActionDeps {
  workspaceId: string | null | undefined;
  postAndRefresh: (url: string, body?: unknown, successMessage?: string) => Promise<unknown>;
  setOutput: (subtitle: unknown, content: unknown) => void;
  navigate: (screen: string) => void;
  withLoading: (target: LoadingTarget, asyncFn: () => Promise<unknown>, actionKey?: string) => Promise<unknown>;
  actionLockKey: (action: string, ...parts: unknown[]) => string;
}

export async function serviceAction(service: string, action: string, deps: WorkspaceActionDeps): Promise<void> {
  const workspaceId = requireWorkspaceId(deps);
  await deps.postAndRefresh(`/admin/services/${encodeURIComponent(service)}/${action}?workspaceId=${encodeURIComponent(workspaceId)}`, {}, `Service ${action} requested.`);
}

export async function loadServiceLogs(service: string, deps: WorkspaceActionDeps): Promise<void> {
  const workspaceId = requireWorkspaceId(deps);
  const text = await fetchText(`/admin/services/${encodeURIComponent(service)}/logs?workspaceId=${encodeURIComponent(workspaceId)}&tail=240`);
  deps.setOutput("Last 240 lines.", text || "No logs available.");
  deps.navigate("settings");
}

export async function loadProcessLogs(processId: string, deps: WorkspaceActionDeps): Promise<void> {
  const workspaceId = requireWorkspaceId(deps);
  const text = await fetchText(`/admin/processes/${encodeURIComponent(processId)}/logs?workspaceId=${encodeURIComponent(workspaceId)}&maxBytes=120000`);
  deps.setOutput("Tail of tracked process log.", text || "No logs available.");
  deps.navigate("settings");
}

export async function stopProcess(processId: string, deps: WorkspaceActionDeps): Promise<void> {
  const workspaceId = requireWorkspaceId(deps);
  await deps.postAndRefresh(`/admin/processes/${encodeURIComponent(processId)}/stop`, { workspaceId }, "Process stopped.");
}

export async function openPreview(event: SubmitEvent, deps: WorkspaceActionDeps): Promise<void> {
  event.preventDefault();
  const form = event.currentTarget as HTMLFormElement;
  const formData = new FormData(form);
  const port = formString(formData, "port");
  const workspaceId = requireWorkspaceId(deps);
  await deps.withLoading(
    event.submitter,
    async () => {
      await deps.postAndRefresh("/admin/previews/open", { workspaceId, port }, "Preview opened.");
      form.reset();
    },
    deps.actionLockKey("preview-open", port)
  );
}

function requireWorkspaceId(deps: WorkspaceActionDeps): string {
  if (!deps.workspaceId) throw new Error("Open a workspace route before running this action.");
  return deps.workspaceId;
}

export async function closePreview(previewId: string, deps: WorkspaceActionDeps): Promise<void> {
  const workspaceId = requireWorkspaceId(deps);
  await deps.postAndRefresh(`/admin/previews/${encodeURIComponent(previewId)}/close`, { workspaceId }, "Preview closed.");
}
