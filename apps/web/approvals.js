import { actionButton, badge, div, empty, item, meta, row, span, titleLine } from "./dom.js";
import { riskTone } from "./format.js";
export function renderApprovals(approvals, deps) {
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
    deps.refs.approvals.replaceChildren(...notices, ...approvals.map((approval) => item([
        row([
            titleLine(approval.action, [badge(approval.status, approval.status === "pending" ? "warn" : "ok"), badge(approval.risk, riskTone(approval.risk))]),
            approvalActions(approval, deps)
        ]),
        meta(`${approval.id} / ${approval.workspaceId ?? "no workspace"}`),
        meta(approval.reason ?? JSON.stringify(approval.request ?? {}))
    ])));
    if (!approvals.length)
        deps.refs.approvals.append(empty("No approvals pending. Sensitive actions will appear here for your review."));
}
function approvalActions(approval, deps) {
    if (approval.status !== "pending")
        return span("meta", "");
    if (!deps.passwordReady) {
        return div("actions", [actionButton("Set Password", () => deps.navigate("settings"), "primary")]);
    }
    return div("actions", [
        actionButton("Approve", (e) => void deps.withLoading(e.currentTarget, () => deps.respondApproval(String(approval.id), "approved"), deps.actionLockKey("approval", approval.id, "approve"))),
        actionButton("Deny", (e) => void deps.withLoading(e.currentTarget, () => deps.respondApproval(String(approval.id), "denied"), deps.actionLockKey("approval", approval.id, "deny")), "danger")
    ]);
}
//# sourceMappingURL=approvals.js.map