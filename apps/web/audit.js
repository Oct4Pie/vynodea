import { badge, code, emptyState, item, meta, row, titleLine } from "./dom.js";
import { formatDate, riskTone } from "./format.js";
export function renderRecentAudit(entries, deps) {
    const recent = entries.slice(0, 6);
    deps.refs.recentAuditCount.textContent = String(recent.length);
    renderAuditEntries(recent, deps.refs.recentAudit);
}
export function renderAudit(entries, deps) {
    deps.refs.auditCount.textContent = String(entries.length);
    renderAuditEntries(entries, deps.refs.audit);
}
function renderAuditEntries(entries, target) {
    target.replaceChildren(...entries.map((entry) => item([
        row([
            titleLine(entry.tool, [
                badge(entry.result, entry.result === "success" ? "ok" : "danger"),
                badge(entry.risk, riskTone(entry.risk))
            ]),
            meta(formatDate(entry.timestamp))
        ]),
        entry.error ? meta(entry.error) : code(entry.argsHash),
        meta([
            entry.clientId,
            entry.workspaceId ? `workspace ${entry.workspaceId}` : null,
            entry.approvalId ? `approval ${entry.approvalId}` : null
        ].filter(Boolean).join(" / "))
    ])));
    if (!entries.length)
        target.append(emptyState("No activity yet", "Actions performed by connected agents and clients will appear here."));
}
//# sourceMappingURL=audit.js.map