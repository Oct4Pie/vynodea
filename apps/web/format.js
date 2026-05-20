export function statusTone(status) {
    if (status === "running" || status === "available")
        return "ok";
    if (status === "error")
        return "danger";
    if (status === "created")
        return "warn";
    return "muted";
}
export function riskTone(risk) {
    if (risk === "safe")
        return "ok";
    if (risk === "high" || risk === "blocked")
        return "danger";
    if (risk === "medium")
        return "warn";
    return "muted";
}
export function formatDate(value) {
    if (!value)
        return "Not available yet";
    const date = new Date(String(value));
    if (Number.isNaN(date.getTime()))
        return String(value);
    return date.toLocaleString();
}
export function formatBytes(value) {
    const bytes = Number(value ?? 0);
    const units = ["B", "KB", "MB", "GB", "TB"];
    let amount = bytes;
    let unit = 0;
    while (amount >= 1024 && unit < units.length - 1) {
        amount /= 1024;
        unit += 1;
    }
    return `${amount.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}
export function errorMessage(error) {
    if (error instanceof Error)
        return error.message;
    return String(error);
}
export function statusBadgeClass(status) {
    if (status === "ok" || status === "added" || status === "new file")
        return "ok";
    if (status === "deleted" || status === "unmerged" || status === "danger")
        return "danger";
    if (status === "untracked" || status === "copied" || status === "renamed")
        return "warn";
    return "muted";
}
//# sourceMappingURL=format.js.map