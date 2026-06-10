// SPDX-License-Identifier: Apache-2.0
import type { ApprovalRiskThreshold, RiskLevel } from "@vynodea/shared";

const riskRank: Record<RiskLevel, number> = {
  safe: 0,
  medium: 1,
  high: 2,
  blocked: 3
};

export function normalizeApprovalRiskThreshold(input: unknown): ApprovalRiskThreshold {
  return input === "medium" || input === "high" || input === "blocked" || input === "never" ? input : "never";
}

export function approvalRequiredForRisk(threshold: ApprovalRiskThreshold | undefined, risk: RiskLevel): boolean {
  const normalized = normalizeApprovalRiskThreshold(threshold);
  if (normalized === "never" || risk === "safe") return false;
  return riskRank[risk] >= riskRank[normalized];
}
