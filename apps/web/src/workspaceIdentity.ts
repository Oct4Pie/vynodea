// SPDX-License-Identifier: Apache-2.0
import type { JsonRecord } from "./types.js";

export function normalizeNameToSlug(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-+)|(-+$)/g, "")
    .replace(/-+/g, "-");
}

export function findExistingWorkspace(workspaces: JsonRecord[], name: unknown): JsonRecord | null {
  const targetSlug = normalizeNameToSlug(name);
  if (!targetSlug) return null;
  const matches = workspaces.filter((workspace) => normalizeNameToSlug(workspace.name) === targetSlug);
  if (!matches.length) return null;
  return matches.sort((a, b) => new Date(b.lastUsedAt || b.createdAt || 0).getTime() - new Date(a.lastUsedAt || a.createdAt || 0).getTime())[0] ?? null;
}
