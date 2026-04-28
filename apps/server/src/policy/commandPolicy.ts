import { PolicyDeniedError, type RiskLevel } from "@mcp-dev-runtime/shared";

export function assertCommandAllowed(command: string, risk: RiskLevel): void {
  if (risk === "blocked") {
    throw new PolicyDeniedError(`Blocked command: ${command}`);
  }
  if (risk === "high") {
    throw new PolicyDeniedError("High-risk command requires approval. Approval persistence is not enabled in this MVP.");
  }
}
