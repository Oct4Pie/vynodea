import { PolicyDeniedError, type RiskLevel } from "@vynodea/shared";

export function assertCommandAllowed(command: string, risk: RiskLevel): void {
  if (risk === "blocked") {
    const hint = isLikelyDevServerCommand(command)
      ? " This looks like a normal dev-server command. Try exec.start for long-running servers or preview.open after the service is running."
      : "";
    throw new PolicyDeniedError(`Blocked command: ${command}.${hint}`);
  }
  if (risk === "high") {
    throw new PolicyDeniedError("High-risk command requires approval. Request approval, then rerun with the approved approvalId.");
  }
}

function isLikelyDevServerCommand(command: string): boolean {
  return /\b(vite|next dev|react-scripts start|npm run dev|pnpm dev|yarn dev|webpack serve)\b/i.test(command);
}
