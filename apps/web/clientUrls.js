export function localMcpUrl(summary) {
    return typeof summary?.runtime?.mcpUrl === "string" ? summary.runtime.mcpUrl : null;
}
export function remoteMcpUrl(summary) {
    const publicUrl = summary?.runtime?.publicUrl;
    if (typeof publicUrl !== "string" || !publicUrl.startsWith("https://"))
        return null;
    return `${publicUrl.replace(/\/$/, "")}/mcp`;
}
export function preferredClientUrl(summary) {
    return remoteMcpUrl(summary) || localMcpUrl(summary);
}
//# sourceMappingURL=clientUrls.js.map