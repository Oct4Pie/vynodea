// SPDX-License-Identifier: Apache-2.0
import { actionButton, badge, checkIcon, code, div, meta, row, stat, strong, titleLine } from "./dom.js";
import type { JsonRecord } from "./types.js";

export interface OverviewRenderDeps {
  refs: JsonRecord;
  navigate: (screen: string, workspaceId?: string, tab?: string) => void;
  preferredClientUrl: (summary: JsonRecord | null | undefined) => string | null;
  localMcpUrl: (summary: JsonRecord | null | undefined) => string | null;
  remoteMcpUrl: (summary: JsonRecord | null | undefined) => string | null;
  pluralize: (count: number, singular: string, plural: string) => string;
  copyText: (value: string) => Promise<void>;
  toast: (message: string, type?: string) => void;
}

export function renderOverviewActions(summary: JsonRecord, deps: OverviewRenderDeps): void {
  const { refs, navigate } = deps;
  if (!refs.overviewActions) return;
  const routeWorkspace = summary.routeWorkspace;
  const pendingApprovals = (summary.approvals ?? []).filter((approval: JsonRecord) => approval.status === "pending").length;
  const expiredApprovals = (summary.approvals ?? []).filter((approval: JsonRecord) => approval.status === "expired").length;
  const workspaceCount = summary.workspaces?.length ?? 0;

  const buttons: HTMLElement[] = [];

  // Primary action: workspace navigation
  if (workspaceCount > 0) {
    buttons.push(actionButton(routeWorkspace ? `Open ${routeWorkspace.name}` : "Go to workspaces", () => {
      if (routeWorkspace) navigate("workspace-detail", routeWorkspace.id);
      else navigate("workspaces");
    }, "primary"));
  } else {
    buttons.push(actionButton("Create workspace", () => navigate("workspaces"), "primary"));
  }

  // Approvals (only show if there are pending ones)
  if (pendingApprovals) {
    buttons.push(actionButton(`Review ${pendingApprovals} approval${pendingApprovals === 1 ? "" : "s"}`, () => navigate("settings"), "danger"));
  }

  // GitHub
  const githubReady = (summary.githubRepos?.length ?? 0) > 0 || Boolean(summary.githubStatus?.cloud?.configured || summary.githubStatus?.installUrl);
  buttons.push(actionButton(githubReady ? "Manage GitHub" : "Connect GitHub", () => navigate("github")));

  // Review changes (only show if there's a workspace to review)
  if (routeWorkspace) {
    buttons.push(actionButton("Review Changes", () => navigate("workspace-detail", routeWorkspace.id, "git")));
  }

  refs.overviewActions.replaceChildren(...buttons);
}

export function renderStats(summary: JsonRecord, deps: OverviewRenderDeps): void {
  const { refs, preferredClientUrl, remoteMcpUrl, pluralize, navigate, copyText, toast } = deps;
  const runningProcesses = (summary.processes ?? []).filter((p: JsonRecord) => p.status === "running").length;
  const pendingApprovals = (summary.approvals ?? []).filter((approval: JsonRecord) => approval.status === "pending").length;
  const expiredApprovals = (summary.approvals ?? []).filter((approval: JsonRecord) => approval.status === "expired").length;
  const routeWorkspace = summary.routeWorkspace;
  const clientUrl = preferredClientUrl(summary);

  const agentStat = stat("Agent URL", clientUrl ?? "Not running yet", remoteMcpUrl(summary) ? "Public connection URL for hosted clients." : "Local connection URL for clients on this machine.");
  if (clientUrl) {
    agentStat.style.cursor = "pointer";
    agentStat.title = "Click to copy";
    agentStat.addEventListener("click", () => { void copyText(clientUrl); toast("Agent URL copied.", "success"); });
  }

  const workspaceStat = stat("Workspace", routeWorkspace ? routeWorkspace.name : String(summary.workspaces?.length ?? 0), routeWorkspace ? routeWorkspace.status : "Open a workspace route to inspect it.");
  workspaceStat.style.cursor = "pointer";
  workspaceStat.addEventListener("click", () => navigate("workspaces"));

  const approvalStat = stat("Approvals", pendingApprovals ? String(pendingApprovals) : expiredApprovals ? `${expiredApprovals} expired` : "0", approvalStatusDetail(summary, pendingApprovals, expiredApprovals));
  if (pendingApprovals || expiredApprovals) {
    approvalStat.style.cursor = "pointer";
    approvalStat.addEventListener("click", () => navigate("settings"));
  }

  const processStat = stat(
    "Processes",
    String(runningProcesses),
    `${pluralize(summary.services?.length ?? 0, "service", "services")}, ${pluralize(summary.previews?.length ?? 0, "preview", "previews")}`
  );

  refs.overviewStats.replaceChildren(agentStat, workspaceStat, approvalStat, processStat);
}

function approvalStatusDetail(summary: JsonRecord, pending: number, expired: number): string {
  if (pending) return "Action needed: review pending approvals in Settings.";
  if (expired) return "Some approvals expired. Run the action again if still needed.";
  return summary.runtime?.approvalRespondEnabled ? "Approval password ready." : "Set an approval password in Settings.";
}

export function renderSetup(summary: JsonRecord, deps: OverviewRenderDeps): void {
  const { refs, preferredClientUrl } = deps;
  const clientUrl = preferredClientUrl(summary);
  const items = [
    { label: "Dashboard", state: "done", detail: window.location.origin },
    { label: "Local environment", state: summary.runtime?.mcpUrl ? "done" : "todo", detail: summary.runtime?.mcpUrl ?? "Run vynodea start or vynodea start --cloud." },
    { label: "Workspace", state: (summary.workspaces?.length ?? 0) > 0 ? "done" : "todo", detail: summary.routeWorkspace ? `${summary.routeWorkspace.name} is open.` : "Create or open a workspace to get started." },
    { label: "Agent setup", state: clientUrl ? "done" : "todo", detail: clientUrl ? "Copy the agent URL below into your MCP client." : "Start the runtime to reveal the agent URL." }
  ];
  const done = items.filter((i) => i.state === "done").length;
  const allDone = done === items.length;
  refs.setupState.textContent = allDone ? "✓ complete" : `${done}/${items.length}`;
  refs.setupState.className = `badge ${allDone ? "ok" : "warn"}`;

  // When all steps are done, show a compact "All set" message instead of the full checklist
  if (allDone) {
    const doneMsg = div("check-done-msg", [
      checkIcon("ok"),
      meta("All set — your environment is ready.")
    ]);
    refs.setupList.replaceChildren(doneMsg);
    return;
  }

  refs.setupList.replaceChildren(
    ...items.map((item) =>
      div("check-row", [
        checkIcon(item.state === "done" ? "ok" : "warn"),
        div("check-copy", [strong(item.label), meta(item.detail)])
      ])
    )
  );
}

export function renderClientSetup(summary: JsonRecord, deps: OverviewRenderDeps): void {
  const { refs, localMcpUrl, remoteMcpUrl } = deps;
  const localUrl = localMcpUrl(summary);
  const publicUrl = remoteMcpUrl(summary);
  const publicReady = Boolean(publicUrl);
  refs.clientSetupState.textContent = publicReady ? "public ready" : "local only";
  refs.clientSetupState.className = `badge ${publicReady ? "ok" : "warn"}`;

  const cards = [
    {
      name: "Claude / ChatGPT",
      badge: publicReady ? "public" : "cloud needed",
      tone: publicReady ? "ok" : "warn",
      detail: publicReady ? "Use this URL in hosted MCP client settings." : "Start cloud mode to get a public HTTPS client URL.",
      value: publicUrl,
      fallback: "No public URL yet"
    },
    {
      name: "Cursor / Gemini CLI",
      badge: "local",
      tone: "info",
      detail: "Use this while Vynodea is running on this machine.",
      value: localUrl,
      fallback: "Runtime is not running"
    },
    {
      name: "Stdio Clients",
      badge: "command",
      tone: "muted",
      detail: "Use this for clients that launch the MCP server process directly.",
      value: "vynodea mcp --stdio",
      fallback: "vynodea mcp --stdio"
    }
  ];

  refs.clientSetupCards.replaceChildren(...cards.map((card) => clientSetupCard(card, deps)));
}

interface ClientSetupCard {
  name: string;
  badge: string;
  tone: string;
  detail: string;
  value: string | null;
  fallback: string;
}

function clientSetupCard(card: ClientSetupCard, deps: OverviewRenderDeps): HTMLDivElement {
  const { copyText, toast } = deps;
  const copyButton = actionButton("Copy", async () => {
    if (!card.value) return;
    await copyText(card.value);
    toast(`Copied ${card.name} setup value.`, "success");
  }, "primary");
  copyButton.disabled = !card.value;
  const value = code(card.value || card.fallback);
  if (!card.value) value.classList.add("muted-code");
  return div("client-card", [
    row([titleLine(card.name, [badge(card.badge, card.tone)]), copyButton]),
    meta(card.detail),
    value
  ]);
}
