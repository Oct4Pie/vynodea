// SPDX-License-Identifier: Apache-2.0
import type { JsonRecord } from "./types.js";

export function normalizeSearchQuery(value: unknown): string[] {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

export function filterGithubRepos(repos: JsonRecord[], query: string[]): JsonRecord[] {
  if (!query.length) return repos;
  return repos.filter((repo) => {
    const haystack = [
      repo.fullName,
      repo.owner,
      repo.repo,
      repo.cloneUrl,
      repo.htmlUrl,
      repo.defaultBranch,
      repo.targetBranch,
      repo.visibility,
      repo.private ? "private" : "public",
      repo.source,
      repo.status
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return query.every((part) => haystack.includes(part));
  });
}
