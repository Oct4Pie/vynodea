export function normalizeNameToSlug(value) {
    return String(value ?? "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-+)|(-+$)/g, "")
        .replace(/-+/g, "-");
}
export function findExistingWorkspace(workspaces, name) {
    const targetSlug = normalizeNameToSlug(name);
    if (!targetSlug)
        return null;
    const matches = workspaces.filter((workspace) => normalizeNameToSlug(workspace.name) === targetSlug);
    if (!matches.length)
        return null;
    return matches.sort((a, b) => new Date(b.lastUsedAt || b.createdAt || 0).getTime() - new Date(a.lastUsedAt || a.createdAt || 0).getTime())[0] ?? null;
}
//# sourceMappingURL=workspaceIdentity.js.map