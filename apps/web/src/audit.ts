// SPDX-License-Identifier: Apache-2.0
import { badge, code, emptyState, item, meta, row, titleLine } from "./dom.js";
import { formatDate, riskTone } from "./format.js";
import type { JsonRecord } from "./types.js";

function truncateHash(hash: string): string {
  if (!hash) return "";
  if (hash.startsWith("sha256:")) return hash.slice(0, 15) + "…";
  if (hash.length > 16) return hash.slice(0, 12) + "…";
  return hash;
}

export interface AuditRenderDeps {
  refs: JsonRecord;
}

export function renderRecentAudit(entries: JsonRecord[], deps: AuditRenderDeps): void {
  const recent = entries.slice(0, 6);
  deps.refs.recentAuditCount.textContent = String(recent.length);
  renderAuditEntries(recent, deps.refs.recentAudit);
}

export function renderAudit(entries: JsonRecord[], deps: AuditRenderDeps): void {
  deps.refs.auditCount.textContent = String(entries.length);
  renderAuditEntries(entries, deps.refs.audit);
}

function renderAuditEntries(entries: JsonRecord[], target: HTMLElement): void {
  target.replaceChildren(
    ...entries.map((entry) =>
      item([
        row([
          titleLine(entry.tool, [
            badge(entry.result, entry.result === "success" ? "ok" : "danger"),
            badge(entry.risk, riskTone(entry.risk))
          ]),
          meta(formatDate(entry.timestamp))
        ]),
        entry.error ? meta(entry.error) : code(truncateHash(entry.argsHash)),
        meta([
          entry.clientId,
          entry.workspaceId ? `workspace ${entry.workspaceId}` : null,
          entry.approvalId ? `approval ${entry.approvalId}` : null
        ].filter(Boolean).join(" / "))
      ])
    )
  );
  if (!entries.length) target.append(emptyState("No activity yet", "Actions performed by connected agents and clients will appear here."));
}
