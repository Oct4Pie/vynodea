import { actionButton, badge, code, detail, div, empty, item, linkButton, meta, row, titleLine } from "./dom.js";
import { formatDate, riskTone, statusTone } from "./format.js";
import type { JsonRecord, LoadingTarget } from "./types.js";

export interface WorkspacePanelDeps {
  refs: JsonRecord;
  workspaceId: string | null | undefined;
  withLoading: (target: LoadingTarget, asyncFn: () => Promise<unknown>, actionKey?: string) => Promise<unknown>;
  actionLockKey: (action: string, ...parts: unknown[]) => string;
  loadProcessLogs: (processId: string) => Promise<unknown>;
  stopProcess: (processId: string) => Promise<unknown>;
  serviceAction: (service: string, action: string) => Promise<unknown>;
  loadServiceLogs: (service: string) => Promise<unknown>;
  closePreview: (previewId: string) => Promise<unknown>;
  loadPrDraftDiff: (draftId: string) => Promise<unknown>;
  publishPrDraft: (draftId: string) => Promise<unknown>;
}

export function renderWsProcesses(processes: JsonRecord[], deps: WorkspacePanelDeps): void {
  deps.refs.wsProcessCount.textContent = String(processes.length);
  deps.refs.wsProcesses.replaceChildren(
    ...processes.map((process) =>
      item([
        row([
          titleLine(process.cmd, [badge(process.status, process.status === "running" ? "ok" : "muted"), badge(process.risk, riskTone(process.risk))]),
          div("actions", [
            actionButton("Logs", () => void deps.loadProcessLogs(String(process.id))),
            process.status === "running"
              ? actionButton("Stop", (event) => void deps.withLoading(event.currentTarget, () => deps.stopProcess(String(process.id)), deps.actionLockKey("process-stop", process.id)), "danger")
              : null
          ])
        ]),
        meta(`${process.id} / ${process.cwd} / ${formatDate(process.startedAt)}`),
        code(process.logPath)
      ])
    )
  );
  if (!processes.length) deps.refs.wsProcesses.append(empty("No processes running. Start the workspace to see activity."));
}

export function renderWsServices(services: JsonRecord[], deps: WorkspacePanelDeps): void {
  deps.refs.wsServiceCount.textContent = String(services.length);
  deps.refs.wsServices.replaceChildren(
    ...services.map((service) =>
      item([
        row([
          titleLine(service.name, [badge(service.status, statusTone(service.status)), badge(service.role)]),
          div("actions", [
            actionButton("Start", (event) => void deps.withLoading(event.currentTarget, () => deps.serviceAction(String(service.name), "start"), deps.actionLockKey("service-start", deps.workspaceId, service.name))),
            actionButton("Restart", (event) => void deps.withLoading(event.currentTarget, () => deps.serviceAction(String(service.name), "restart"), deps.actionLockKey("service-restart", deps.workspaceId, service.name))),
            actionButton("Logs", () => void deps.loadServiceLogs(String(service.name))),
            actionButton("Stop", (event) => void deps.withLoading(event.currentTarget, () => deps.serviceAction(String(service.name), "stop"), deps.actionLockKey("service-stop", deps.workspaceId, service.name)), "danger")
          ])
        ]),
        meta(service.image),
        meta(service.ports?.length ? service.ports.map((port: JsonRecord) => `${port.containerPort}${port.hostPort ? ` -> ${port.host}:${port.hostPort}` : ""}`).join(", ") : "no published ports")
      ])
    )
  );
  if (!services.length) deps.refs.wsServices.append(empty("No services running. Start the workspace first."));
}

export function renderWsPreviews(previews: JsonRecord[], deps: WorkspacePanelDeps): void {
  deps.refs.wsPreviewCount.textContent = String(previews.length);
  deps.refs.wsPreviews.replaceChildren(
    ...previews.map((preview) =>
      item([
        row([
          titleLine(`Port ${preview.port}`, [badge(preview.status, preview.status === "open" ? "ok" : "muted")]),
          div("actions", [
            linkButton("Open", preview.url),
            preview.status === "open"
              ? actionButton("Close", (event) => void deps.withLoading(event.currentTarget, () => deps.closePreview(String(preview.id)), deps.actionLockKey("preview-close", preview.id)), "danger")
              : null
          ])
        ]),
        code(preview.url),
        meta(`${preview.host}:${preview.hostPort} / ${formatDate(preview.createdAt)}`)
      ])
    )
  );
  if (!previews.length) deps.refs.wsPreviews.append(empty("No previews open. Enter a port above to create one."));
}

export function renderWsPrDrafts(drafts: JsonRecord[], deps: WorkspacePanelDeps): void {
  deps.refs.wsPrCount.textContent = String(drafts.length);
  deps.refs.wsPrDrafts.replaceChildren(
    ...drafts.map((draft) =>
      item([
        row([
          titleLine(draft.title, [badge(draft.status, draft.status === "draft" ? "warn" : "ok")]),
          div("actions", [
            actionButton("Diff", () => void deps.loadPrDraftDiff(String(draft.id))),
            draft.status === "draft"
              ? actionButton("Publish", (event) => void deps.withLoading(event.currentTarget, () => deps.publishPrDraft(String(draft.id)), deps.actionLockKey("publish-pr", draft.id)), "primary")
              : linkButton("Open PR", draft.publishedUrl)
          ])
        ]),
        meta(`${draft.sourceRepo ?? "unlinked repo"} / ${draft.targetBranch} <- ${draft.branchName}`),
        meta(`${draft.id} / workspace ${draft.workspaceId}`),
        draft.description ? meta(String(draft.description).slice(0, 220)) : meta("No description provided.")
      ])
    )
  );
  if (!drafts.length) deps.refs.wsPrDrafts.append(empty("No drafts yet. Fill out the form above to create one."));
}

export function renderWsGithubSource(workspace: JsonRecord, deps: WorkspacePanelDeps): void {
  const source = workspace.source;
  if (!source) {
    deps.refs.wsGithubSource.innerHTML = `<div class="empty">This workspace has no external source. You can connect a source repository later for managed refresh or PR publishing.</div>`;
    return;
  }
  deps.refs.wsGithubSource.replaceChildren(
    detail("Repository", source.fullName),
    detail("Target Branch", source.targetBranch || source.defaultBranch || "main"),
    detail("Work Branch", source.workBranch),
    detail("Installation", source.installationId ? String(source.installationId) : "none"),
    detail("Clone URL", source.cloneUrl),
    detail("Last Fetched", source.lastFetchedAt ? formatDate(source.lastFetchedAt) : "not fetched yet")
  );
}
