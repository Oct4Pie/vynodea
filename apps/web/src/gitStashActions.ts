// SPDX-License-Identifier: Apache-2.0
import { fetchText, postJson } from "./api.js";
import { actionButton, badge, div, item, meta, p, row, titleLine } from "./dom.js";
import type { JsonRecord, LoadingTarget } from "./types.js";

export interface GitStashActionDeps {
  routeWorkspaceId: string | null | undefined;
  refs: JsonRecord;
  withLoading: (target: LoadingTarget, asyncFn: () => Promise<unknown>, actionKey?: string) => Promise<unknown>;
  actionLockKey: (action: string, ...parts: unknown[]) => string;
  toast: (message: string, type?: string) => void;
  loadSummary: () => Promise<unknown>;
  setOutput: (subtitle: unknown, content: unknown) => void;
  confirmAction: (options: { title: string; message: string; confirmLabel: string; tone?: "danger" | "primary" }) => Promise<boolean>;
  clearSourceStatus: (workspaceId: string | null | undefined) => void;
  saveWorkspaceStash: (event: SubmitEvent) => Promise<void>;
  showWorkspaceStash: (ref: string, target: LoadingTarget) => Promise<void>;
  popWorkspaceStash: (ref: string, target: LoadingTarget) => Promise<void>;
  dropWorkspaceStash: (ref: string, target: LoadingTarget) => Promise<void>;
}

export async function saveWorkspaceStash(event: SubmitEvent, deps: GitStashActionDeps): Promise<void> {
  event.preventDefault();
  const workspaceId = deps.routeWorkspaceId;
  if (!workspaceId) return;
  await deps.withLoading(event.submitter, async () => {
    await postJson(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/git-stashes`, {
      message: String(deps.refs.wsStashMessage.value ?? ""),
      includeUntracked: Boolean(deps.refs.wsStashIncludeUntracked.checked)
    });
    deps.refs.wsStashMessage.value = "";
    deps.clearSourceStatus(workspaceId);
    deps.toast("Changes stashed.", "success");
    await deps.loadSummary();
  }, deps.actionLockKey("workspace-stash", workspaceId));
}

export async function showWorkspaceStash(ref: string, target: LoadingTarget, deps: GitStashActionDeps): Promise<void> {
  const workspaceId = deps.routeWorkspaceId;
  if (!workspaceId) return;
  await deps.withLoading(target, async () => {
    const text = await fetchText(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/git-stashes/show?ref=${encodeURIComponent(String(ref))}`);
    deps.setOutput(`Stash ${ref}`, text || "No stash diff.");
  }, deps.actionLockKey("workspace-stash-show", workspaceId, ref));
}

export async function popWorkspaceStash(ref: string, target: LoadingTarget, deps: GitStashActionDeps): Promise<void> {
  const workspaceId = deps.routeWorkspaceId;
  if (!workspaceId) return;
  if (!(await deps.confirmAction({ title: `Pop ${ref}?`, message: "This applies the stash to the workspace and removes it from the stash list. Conflicts may require manual resolution.", confirmLabel: "Pop stash", tone: "danger" }))) return;
  await deps.withLoading(target, async () => {
    const result = await postJson<JsonRecord>(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/git-stashes/pop`, { ref });
    deps.setOutput(`Popped ${ref}`, result.output ?? "");
    deps.clearSourceStatus(workspaceId);
    deps.toast("Stash popped.", "success");
    await deps.loadSummary();
  }, deps.actionLockKey("workspace-stash-pop", workspaceId, ref));
}

export async function dropWorkspaceStash(ref: string, target: LoadingTarget, deps: GitStashActionDeps): Promise<void> {
  const workspaceId = deps.routeWorkspaceId;
  if (!workspaceId) return;
  if (!(await deps.confirmAction({ title: `Drop ${ref}?`, message: "This permanently removes the stash entry without applying it.", confirmLabel: "Drop stash", tone: "danger" }))) return;
  await deps.withLoading(target, async () => {
    const result = await postJson<JsonRecord>(`/admin/workspaces/${encodeURIComponent(String(workspaceId))}/git-stashes/drop`, { ref });
    deps.setOutput(`Dropped ${ref}`, result.output ?? "");
    deps.clearSourceStatus(workspaceId);
    deps.toast("Stash dropped.", "success");
    await deps.loadSummary();
  }, deps.actionLockKey("workspace-stash-drop", workspaceId, ref));
}

export function renderWorkspaceStashes(workspace: JsonRecord, sourceStatus: JsonRecord | null | undefined, deps: GitStashActionDeps): void {
  const stashes = Array.isArray(sourceStatus?.stashes) ? sourceStatus.stashes : [];
  const hasError = Boolean(sourceStatus?.recommendedNextAction && !Array.isArray(sourceStatus?.stashes));
  deps.refs.wsStashCount.textContent = hasError ? "error" : String(stashes.length);
  deps.refs.wsStashCount.className = `badge ${hasError ? "danger" : stashes.length ? "warn" : "muted"}`;
  if (hasError) {
    deps.refs.wsStashes.replaceChildren(p("empty", String(sourceStatus?.recommendedNextAction ?? "Could not load stashes.")));
    return;
  }
  deps.refs.wsStashes.replaceChildren(
    ...stashes.map((stash) =>
      item([
        row([
          titleLine(stash.ref, [badge("stash", "warn")]),
          div("actions", [
            actionButton("Show", (event) => void deps.showWorkspaceStash(String(stash.ref), event.currentTarget)),
            actionButton("Pop", (event) => void deps.popWorkspaceStash(String(stash.ref), event.currentTarget), "primary"),
            actionButton("Drop", (event) => void deps.dropWorkspaceStash(String(stash.ref), event.currentTarget), "danger")
          ])
        ]),
        meta(stash.message ?? "No stash message.")
      ])
    )
  );
  if (!stashes.length) deps.refs.wsStashes.append(p("empty", `No stashes for ${workspace.name}.`));
}
