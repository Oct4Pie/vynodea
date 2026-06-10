// SPDX-License-Identifier: Apache-2.0
// Re-export shared utilities — these are the canonical implementations
export { formatBytes, errorMessage, friendlyErrorMessage, pluralize, formatDate } from "@vynodea/shared";

// Web-specific formatting that doesn't belong in the shared package
export function statusTone(status: string): string {
  if (status === "running" || status === "available") return "ok";
  if (status === "error") return "danger";
  if (status === "created") return "warn";
  return "muted";
}

export function riskTone(risk: string): string {
  if (risk === "safe") return "ok";
  if (risk === "high" || risk === "blocked") return "danger";
  if (risk === "medium") return "warn";
  return "muted";
}

export function statusBadgeClass(status: string): string {
  if (status === "ok" || status === "added" || status === "new file") return "ok";
  if (status === "deleted" || status === "unmerged" || status === "danger") return "danger";
  if (status === "untracked" || status === "copied" || status === "renamed") return "warn";
  return "muted";
}
