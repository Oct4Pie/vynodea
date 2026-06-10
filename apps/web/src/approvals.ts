// SPDX-License-Identifier: Apache-2.0
import { actionButton, badge, code, div, emptyState, item, meta, row, span, titleLine } from "./dom.js";
import { formatDate, riskTone } from "./format.js";
import type { JsonRecord, LoadingTarget } from "./types.js";

export interface ApprovalRenderDeps {
  refs: JsonRecord;
  passwordReady: boolean;
  navigate: (screen: string) => void;
  withLoading: (target: LoadingTarget, asyncFn: () => Promise<unknown>, actionKey?: string) => Promise<unknown>;
  actionLockKey: (action: string, ...parts: unknown[]) => string;
  respondApproval: (approvalId: string, decision: "approved" | "denied") => Promise<unknown>;
}

export function renderApprovals(approvals: JsonRecord[], deps: ApprovalRenderDeps): void {
  const pending = approvals.filter((approval) => approval.status === "pending");
  const expired = approvals.filter((approval) => approval.status === "expired");
  deps.refs.approvalCount.textContent = pending.length ? String(pending.length) : expired.length ? `${expired.length} expired` : "0";
  deps.refs.approvalCount.className = `badge ${pending.length ? "warn" : expired.length ? "danger" : "ok"}`;

  const notices = [
    pending.length && !deps.passwordReady
      ? item([
          row([titleLine("Approval password needed", [badge("setup", "warn")]), actionButton("Set Password", () => deps.navigate("settings"), "primary")]),
          meta("Sensitive actions are waiting. Set a local approval password once, then approve or deny them here.")
        ])
      : null,
    expired.length
      ? item([
          row([titleLine("Some approvals expired", [badge(String(expired.length), "danger")]), actionButton("Review activity", () => deps.navigate("audit"))]),
          meta("Expired approvals cannot be accepted. Run the action again to create a fresh approval request.")
        ])
      : null
  ].filter(Boolean) as HTMLElement[];

  deps.refs.approvals.replaceChildren(
    ...notices,
    ...approvals.map((approval) => approvalCard(approval, deps))
  );
  if (!approvals.length) deps.refs.approvals.append(emptyState("No approvals pending", "Sensitive actions will appear here when they need your review."));
}

function approvalCard(approval: JsonRecord, deps: ApprovalRenderDeps): HTMLDivElement {
  const status = String(approval.status ?? "unknown");
  const card = item([
    row([
      titleLine(approval.action, [badge(status, statusTone(status)), badge(approval.risk, riskTone(approval.risk))]),
      approvalActions(approval, deps)
    ]),
    meta(approvalTiming(approval)),
    meta(`${approval.id} / ${approval.workspaceId ?? "no workspace"}`),
    code(approvalRequestSummary(approval))
  ]);
  if (status === "pending") card.classList.add("approval-pending");
  if (status === "expired") card.classList.add("approval-expired");
  return card;
}

function approvalActions(approval: JsonRecord, deps: ApprovalRenderDeps): HTMLDivElement | HTMLSpanElement {
  const status = String(approval.status ?? "");
  if (status !== "pending") {
    return span("meta", status === "expired" ? "Run the action again to request a new approval." : "Resolved");
  }
  if (!deps.passwordReady) {
    return div("actions", [actionButton("Set Password", () => deps.navigate("settings"), "primary")]);
  }
  return div("actions", [
    actionButton("Approve", (e) => void deps.withLoading(e.currentTarget, () => deps.respondApproval(String(approval.id), "approved"), deps.actionLockKey("approval", approval.id, "approve")), "primary"),
    actionButton("Deny", (e) => void deps.withLoading(e.currentTarget, () => deps.respondApproval(String(approval.id), "denied"), deps.actionLockKey("approval", approval.id, "deny")), "danger")
  ]);
}

function statusTone(status: string): string {
  if (status === "pending") return "warn";
  if (status === "expired") return "danger";
  if (status === "approved") return "ok";
  if (status === "denied") return "danger";
  return "muted";
}

function approvalTiming(approval: JsonRecord): string {
  const expiresAt = Date.parse(String(approval.expiresAt ?? ""));
  const created = approval.createdAt ? `Created ${formatDate(approval.createdAt)}.` : "";
  if (!Number.isFinite(expiresAt)) return created || "Timing unavailable.";
  const remainingMs = expiresAt - Date.now();
  if (String(approval.status) === "pending" && remainingMs > 0) {
    const minutes = Math.max(1, Math.ceil(remainingMs / 60_000));
    return `${created} Expires in about ${minutes} minute${minutes === 1 ? "" : "s"}.`;
  }
  return `${created} Expired ${formatDate(approval.expiresAt)}.`;
}

function approvalRequestSummary(approval: JsonRecord): string {
  const request = approval.request;
  if (request && typeof request === "object") {
    const record = request as JsonRecord;
    if (typeof record.cmd === "string") return record.cmd;
    if (typeof record.path === "string") return record.path;
    if (typeof record.name === "string") return record.name;
  }
  return approval.reason ? String(approval.reason) : JSON.stringify(request ?? {});
}
