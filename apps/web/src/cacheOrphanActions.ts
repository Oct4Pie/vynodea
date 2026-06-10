// SPDX-License-Identifier: Apache-2.0
import { fetchJson, postJson } from "./api.js";
import { badge, detail, item, p, row, titleLine, meta } from "./dom.js";
import { formatBytes, formatDate, friendlyErrorMessage } from "./format.js";
import type { JsonRecord, LoadingTarget } from "./types.js";

export interface CacheOrphanActionDeps {
  refs: JsonRecord;
  withLoading: (target: LoadingTarget, asyncFn: () => Promise<unknown>, actionKey?: string) => Promise<unknown>;
  actionLockKey: (action: string, ...parts: unknown[]) => string;
  confirmAction: (options: { title: string; message: string; confirmLabel: string; tone?: "danger" | "primary" }) => Promise<boolean>;
  toast: (message: string, type?: string) => void;
  loadSummary: () => Promise<unknown>;
}

export async function loadSetupCaches(target: LoadingTarget | null, deps: CacheOrphanActionDeps): Promise<void> {
  const run = async () => {
    const caches = await fetchJson<JsonRecord[]>("/admin/setup-caches");
    renderSetupCaches(Array.isArray(caches) ? caches : [], "", deps);
  };
  if (target) {
    await deps.withLoading(target, run, deps.actionLockKey("setup-caches-refresh"));
  } else {
    await run().catch((error) => renderSetupCaches([], friendlyErrorMessage(error, "setup caches"), deps));
  }
}

export function renderSetupCaches(caches: JsonRecord[], errorText: string, deps: CacheOrphanActionDeps): void {
  deps.refs.setupCacheCount.textContent = errorText ? "error" : String(caches.length);
  deps.refs.setupCacheCount.className = `badge ${errorText ? "danger" : caches.length ? "warn" : "ok"}`;
  if (errorText) {
    deps.refs.setupCaches.replaceChildren(p("empty", errorText));
    return;
  }
  deps.refs.setupCaches.replaceChildren(
    ...caches.map((cache) =>
      item([
        row([
          titleLine(cache.workspaceName ?? cache.workspaceId ?? "Orphaned cache", [
            badge(cache.status ?? "unknown", cache.status === "ready" ? "ok" : cache.status === "stale" || cache.status === "orphaned" ? "warn" : "muted"),
            cache.active ? badge("active", "ok") : null
          ]),
          meta(cache.sizeBytes ? formatBytes(Number(cache.sizeBytes)) : "size unknown")
        ]),
        meta(cache.image),
        cache.staleReason ? meta(cache.staleReason) : null,
        cache.createdAt ? meta(`Created ${formatDate(cache.createdAt)}`) : null
      ])
    )
  );
  if (!caches.length) deps.refs.setupCaches.append(p("empty", "No setup cache images found."));
}

export async function pruneSetupCaches(mode: string, target: LoadingTarget, deps: CacheOrphanActionDeps): Promise<void> {
  const confirmed = mode !== "all" || await deps.confirmAction({
    title: "Prune all setup caches?",
    message: "This removes every setup cache image. Workspaces can recreate caches by running setup again.",
    confirmLabel: "Prune all",
    tone: "danger"
  });
  if (!confirmed) return;
  await deps.withLoading(target, async () => {
    const result = await postJson<JsonRecord>("/admin/setup-caches/prune", { mode });
    deps.toast(`Pruned ${result.removed?.length ?? 0} setup cache image${result.removed?.length === 1 ? "" : "s"}.`, "success");
    await deps.loadSummary();
  }, deps.actionLockKey("setup-cache-prune", mode));
}

export async function cleanupRuntimeProcesses(target: LoadingTarget, deps: CacheOrphanActionDeps): Promise<void> {
  await deps.withLoading(target, async () => {
    const result = await postJson<JsonRecord>("/admin/processes/cleanup", {});
    deps.refs.runtimeCleanupState.textContent = "done";
    deps.refs.runtimeCleanupState.className = "badge ok";
    deps.refs.runtimeCleanupResult.replaceChildren(
      detail("Stopped", String(result.stoppedProcessIds?.length ?? 0)),
      detail("Marked unknown", String(result.markedUnknownProcessIds?.length ?? 0)),
      detail("Closed previews", String(result.closedPreviewIds?.length ?? 0)),
      detail("Still running", String(result.remainingRunningProcessIds?.length ?? 0))
    );
    deps.toast("Runtime process cleanup completed.", "success");
    await deps.loadSummary();
  }, deps.actionLockKey("runtime-cleanup-processes"));
}

export async function loadRuntimeOrphans(target: LoadingTarget | null, deps: CacheOrphanActionDeps): Promise<void> {
  const run = async () => {
    const result = await fetchJson<JsonRecord>("/admin/runtime-orphans");
    renderRuntimeOrphans(result, deps);
  };
  if (target) {
    await deps.withLoading(target, run, deps.actionLockKey("runtime-orphans-list"));
  } else {
    await run().catch((error) => renderRuntimeOrphans({ resources: [], error: friendlyErrorMessage(error, "runtime orphans") }, deps));
  }
}

export function renderRuntimeOrphans(result: JsonRecord, deps: CacheOrphanActionDeps): void {
  const resources = Array.isArray(result?.resources) ? result.resources : [];
  const errorText = String(result?.error ?? "");
  deps.refs.runtimeCleanupState.textContent = errorText ? "error" : resources.length ? `${resources.length} orphan${resources.length === 1 ? "" : "s"}` : "clean";
  deps.refs.runtimeCleanupState.className = `badge ${errorText ? "danger" : resources.length ? "warn" : "ok"}`;
  if (errorText) {
    deps.refs.runtimeOrphans.replaceChildren(p("empty", errorText));
    return;
  }
  if (!resources.length) {
    deps.refs.runtimeOrphans.replaceChildren(p("empty", "No orphaned runtime resources found."));
    return;
  }
  deps.refs.runtimeOrphans.replaceChildren(
    ...resources.map((resource) =>
      item([
        row([
          titleLine(String(resource.name ?? "unknown"), [badge(String(resource.type ?? "resource"), resource.type === "container" ? "warn" : "muted")])
        ]),
        meta([resource.workspaceId ? `workspace ${resource.workspaceId}` : "", resource.status ?? ""].filter(Boolean).join(" / ") || "orphaned runtime resource")
      ])
    )
  );
}

export async function pruneRuntimeOrphans(target: LoadingTarget, deps: CacheOrphanActionDeps): Promise<void> {
  if (!(await deps.confirmAction({ title: "Prune orphaned runtime resources?", message: "This removes Docker containers, networks, and volumes that look like they belong to deleted workspaces.", confirmLabel: "Prune orphans", tone: "danger" }))) return;
  await deps.withLoading(target, async () => {
    const result = await postJson<JsonRecord>("/admin/runtime-orphans/prune", {});
    renderRuntimeOrphans({ resources: [] }, deps);
    deps.refs.runtimeCleanupResult.replaceChildren(
      detail("Detected orphans", String(result.resources?.length ?? 0)),
      detail("Removed", String(result.removed?.length ?? 0))
    );
    deps.toast(`Pruned ${result.removed?.length ?? 0} orphaned runtime resource${result.removed?.length === 1 ? "" : "s"}.`, "success");
    await deps.loadSummary();
  }, deps.actionLockKey("runtime-orphans-prune"));
}
