import { actionButton, badge, div, empty, item, meta, row, span, titleLine } from "./dom.js";
import { riskTone } from "./format.js";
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
  const pending = approvals.filter((a) => a.status === "pending");
  deps.refs.approvalCount.textContent = String(pending.length);
  const notices = pending.length && !deps.passwordReady
    ? [
        item([
          row([titleLine("Approval password needed", [badge("setup", "warn")]), actionButton("Set Password", () => deps.navigate("settings"), "primary")]),
          meta("Sensitive actions are waiting. Set a local approval password once, then approve or deny them here.")
        ])
      ]
    : [];
  deps.refs.approvals.replaceChildren(
    ...notices,
    ...approvals.map((approval) =>
      item([
        row([
          titleLine(approval.action, [badge(approval.status, approval.status === "pending" ? "warn" : "ok"), badge(approval.risk, riskTone(approval.risk))]),
          approvalActions(approval, deps)
        ]),
        meta(`${approval.id} / ${approval.workspaceId ?? "no workspace"}`),
        meta(approval.reason ?? JSON.stringify(approval.request ?? {}))
      ])
    )
  );
  if (!approvals.length) deps.refs.approvals.append(empty("No approvals pending. Sensitive actions will appear here for your review."));
}

function approvalActions(approval: JsonRecord, deps: ApprovalRenderDeps): HTMLDivElement | HTMLSpanElement {
  if (approval.status !== "pending") return span("meta", "");
  if (!deps.passwordReady) {
    return div("actions", [actionButton("Set Password", () => deps.navigate("settings"), "primary")]);
  }
  return div("actions", [
    actionButton("Approve", (e) => void deps.withLoading(e.currentTarget, () => deps.respondApproval(String(approval.id), "approved"), deps.actionLockKey("approval", approval.id, "approve"))),
    actionButton("Deny", (e) => void deps.withLoading(e.currentTarget, () => deps.respondApproval(String(approval.id), "denied"), deps.actionLockKey("approval", approval.id, "deny")), "danger")
  ]);
}
