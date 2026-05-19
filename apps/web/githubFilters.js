export function normalizeSearchQuery(value) {
    return String(value ?? "")
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
}
export function filterGithubRepos(repos, query) {
    if (!query.length)
        return repos;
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
//# sourceMappingURL=githubFilters.js.map