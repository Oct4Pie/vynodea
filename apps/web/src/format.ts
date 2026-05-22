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

export function formatDate(value: unknown): string {
  if (!value) return "Not available yet";
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

export function formatBytes(value: unknown): string {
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

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function statusBadgeClass(status: string): string {
  if (status === "ok" || status === "added" || status === "new file") return "ok";
  if (status === "deleted" || status === "unmerged" || status === "danger") return "danger";
  if (status === "untracked" || status === "copied" || status === "renamed") return "warn";
  return "muted";
}

export function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}
