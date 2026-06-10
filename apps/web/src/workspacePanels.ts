// SPDX-License-Identifier: Apache-2.0
import { actionButton, badge, code, detail, div, empty, emptyState, item, linkButton, meta, row, titleLine } from "./dom.js";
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
  openPrDraftDetails: (draftId: string) => Promise<unknown>;
  publishPrDraft: (draftId: string) => Promise<unknown>;
  updatePrDraft: (draftId: string, target?: LoadingTarget) => Promise<unknown>;
  deletePrDraft: (draftId: string, target?: LoadingTarget) => Promise<unknown>;
  openPrDraftList: () => void;
  selectedPrDraftId?: string | null;
  selectedPrDraft?: JsonRecord | null;
  selectedPrDraftLoadingId?: string | null;
  renderPrDraftDiff: (draft: JsonRecord, target: HTMLElement) => void;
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
  if (!processes.length) deps.refs.wsProcesses.append(emptyState("No running commands", "Start a command or service in this workspace to see activity here."));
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
  if (!services.length) deps.refs.wsServices.append(emptyState("No services running", "Start the workspace to see containers, ports, and logs here."));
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
  if (!previews.length) deps.refs.wsPreviews.append(emptyState("No previews open", "Enter a port above to open a browser preview for this workspace."));
}

export function renderWsPrDrafts(drafts: JsonRecord[], deps: WorkspacePanelDeps): void {
  deps.refs.wsPrCount.textContent = String(drafts.length);
  deps.refs.wsPrDrafts.replaceChildren(
    ...drafts.map((draft) => {
      const draftId = String(draft.id);
      const openDraft = () => void deps.openPrDraftDetails(draftId);
      const main = document.createElement("button");
      main.type = "button";
      main.className = "pr-draft-main";
      main.setAttribute("aria-label", `Open PR draft ${String(draft.title ?? draft.id)}`);
      main.append(
        titleLine(draft.title, [badge(draft.status, draft.status === "draft" ? "warn" : "ok")]),
        meta(`${draft.sourceRepo ?? "No linked repository"} / ${draft.targetBranch} <- ${draft.branchName}`),
        meta(`${draft.id} / workspace ${draft.workspaceId}`),
        draft.description ? meta(String(draft.description).slice(0, 220)) : meta("No description provided.")
      );
      main.addEventListener("click", openDraft);
      const card = item([
        row([
          main,
          div("actions", [
            draft.status === "draft"
              ? actionButton("Publish", (event) => void deps.withLoading(event.currentTarget, () => deps.publishPrDraft(draftId), deps.actionLockKey("publish-pr", draft.id)), "primary")
              : linkButton("Open PR", draft.publishedUrl),
            actionButton("Delete", (event) => void deps.deletePrDraft(draftId, event.currentTarget), "danger")
          ])
        ])
      ]);
      card.classList.add("interactive-item");
      return card;
    })
  );
  if (!drafts.length) deps.refs.wsPrDrafts.append(emptyState("No pull request drafts yet", "Create a draft from the workspace changes when you are ready to review or publish."));
}

export function renderWsPrDraftDetail(summary: JsonRecord, deps: WorkspacePanelDeps): void {
  const draftId = String(summary.id);
  const draft = deps.selectedPrDraft?.id === draftId ? deps.selectedPrDraft : summary;
  const view = div("pr-draft-view", [
    row([
      actionButton("Back to drafts", () => deps.openPrDraftList()),
      div("actions", [
        draft.status === "draft"
          ? actionButton("Publish", (event) => void deps.withLoading(event.currentTarget, () => deps.publishPrDraft(draftId), deps.actionLockKey("publish-pr", draftId)), "primary")
          : draft.publishedUrl
            ? linkButton("Open PR", draft.publishedUrl)
            : null,
        draft.status === "draft" ? actionButton("Update from Workspace", (event) => void deps.updatePrDraft(draftId, event.currentTarget)) : null,
        actionButton("Delete", (event) => void deps.deletePrDraft(draftId, event.currentTarget), "danger")
      ])
    ]),
    titleLine(draft.title ?? "PR draft", [badge(draft.status ?? "loading", draft.status === "draft" ? "warn" : draft.status === "published" ? "ok" : "muted")]),
    meta(`${draft.sourceRepo ?? "No linked repository"} / ${draft.targetBranch ?? "No target branch"} <- ${draft.branchName ?? "No working branch"}`),
    meta(`${draft.id} / workspace ${draft.workspaceId ?? deps.workspaceId ?? "Not available yet"}`)
  ]);
  if (deps.selectedPrDraftLoadingId === draftId) {
    view.append(empty("Loading PR draft..."));
    deps.refs.wsPrDetail.replaceChildren(view);
    return;
  }
  if (draft.loadError) {
    view.append(empty(draft.loadError));
    deps.refs.wsPrDetail.replaceChildren(view);
    return;
  }
  const details = div("detail-list pr-draft-detail-list", [
    detail("Title", draft.title),
    detail("Status", draft.status),
    detail("Repository", draft.sourceRepo ?? "No linked repository"),
    detail("Target", draft.targetBranch),
    detail("Branch", draft.branchName),
    detail("Working branch", draft.workRef ?? "Not available yet"),
    detail("Base SHA", draft.baseSha),
    detail("Draft ID", draft.id),
    detail("Path Scope", draft.paths?.length ? draft.paths.join(", ") : "entire workspace diff"),
    detail("Created", draft.createdAt ? formatDate(draft.createdAt) : "Not available yet"),
    detail("Updated", draft.updatedAt ? formatDate(draft.updatedAt) : "Not available yet"),
    detail("Published PR", draft.publishedUrl ?? "not published"),
    detail("Published Number", draft.publishedNumber ?? "not published"),
    detail("Published Branch", draft.publishedBranch ?? "not published"),
    detail("Published Head", draft.publishedHeadSha ?? "not published"),
    detail("Published At", draft.publishedAt ? formatDate(draft.publishedAt) : "not published"),
    detail("Current Head", draft.headSha ?? "not checked"),
    detail("Lifecycle", draft.lifecycleStatus ?? (draft.status === "published" ? "published" : "local_draft")),
    detail("Base Outdated", draft.baseOutdated === undefined ? "not checked" : draft.baseOutdated ? "yes" : "no"),
    detail("Conflict Check", draft.conflictCheck ?? "not checked"),
    detail("Included Paths", draft.includedPaths?.length ? draft.includedPaths.join(", ") : "entire workspace diff"),
    detail("Excluded Paths", draft.excludedPaths?.length ? draft.excludedPaths.join(", ") : "none"),
    detail("Warnings", draft.warnings?.length ? draft.warnings.join(" / ") : "none"),
    detail("Generated Groups", draft.generatedArtifactGroups?.length ? String(draft.generatedArtifactGroups.length) : "none"),
    detail("Description", draft.description || "No description provided.")
  ]);
  view.append(details);
  if ("diff" in draft) {
    const diffTarget = div("diff-file-list pr-draft-diff", []);
    deps.renderPrDraftDiff(draft, diffTarget);
    view.append(diffTarget);
  }
  deps.refs.wsPrDetail.replaceChildren(view);
}

export function renderWsGithubSource(workspace: JsonRecord, deps: WorkspacePanelDeps, sourceStatus?: JsonRecord | null): void {
  const source = workspace.source;
  if (!source) {
    deps.refs.wsGithubSource.replaceChildren(
      div("empty", ["This workspace has no external source. You can connect a source repository later for managed refresh or PR publishing."])
    );
    return;
  }
  const localChanges = [
    ...(sourceStatus?.uncommittedTrackedFiles ?? []),
    ...(sourceStatus?.untrackedFiles ?? [])
  ];
  deps.refs.wsGithubSource.replaceChildren(
    detail("Repository", source.fullName),
    detail("Target Branch", source.targetBranch || source.defaultBranch || "main"),
    detail("Work Branch", source.workBranch),
    detail("Local HEAD", sourceStatus?.localHead ?? "checking"),
    detail("Source Base", sourceStatus?.sourceBaseSha ?? source.baseSha ?? "unknown"),
    detail("Latest Source", sourceStatus?.remoteHeadSha ?? sourceStatus?.sourceHeadSha ?? source.sourceHeadSha ?? "unknown"),
    detail("Ahead / Behind", sourceStatus ? `${sourceStatus.aheadBy ?? 0} / ${sourceStatus.behindBy ?? 0}` : "checking"),
    detail("Local Changes", sourceStatus ? String(localChanges.length) : "checking"),
    detail("Runtime Artifacts", sourceStatus ? (sourceStatus.runtimeArtifactsIgnored ? "local-only and ignored" : "warning: visible to Git") : "checking"),
    detail("Stashes", sourceStatus ? String(sourceStatus.stashes?.length ?? 0) : "checking"),
    detail("PR Drafts", sourceStatus ? `${sourceStatus.draftPRs?.length ?? 0} local / ${sourceStatus.publishedPRs?.length ?? 0} published` : "checking"),
    detail("Generated Artifacts", sourceStatus ? String(sourceStatus.generatedArtifactGroups?.length ?? 0) : "checking"),
    detail("Refresh", sourceStatus ? (sourceStatus.safeToRefresh ? "safe now" : "needs commit, stash, draft, or discard") : "checking"),
    detail("Next Action", sourceStatus?.recommendedNextAction ?? "checking source status"),
    detail("Installation", source.installationId ? String(source.installationId) : "none"),
    detail("Clone URL", source.cloneUrl),
    detail("Last Fetched", source.lastFetchedAt ? formatDate(source.lastFetchedAt) : "not fetched yet")
  );
}
