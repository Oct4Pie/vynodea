// SPDX-License-Identifier: Apache-2.0
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  type Approval,
  type RiskLevel,
  NotFoundError,
  PolicyDeniedError
} from "@vynodea/shared";
import type { RuntimeController } from "../runtimeController.js";
import { approvalRequiredForRisk } from "../../policy/approvalPolicy.js";
import { id } from "../helpers/sharedHelpers.js";

function secretsMatch(a: string, b: string): boolean {
  const hmac = (s: string) => createHmac("sha256", "approval-cmp").update(s).digest();
  return timingSafeEqual(hmac(a), hmac(b));
}

function expireApprovalIfNeeded(approval: Approval): Approval {
  if (approval.status === "pending" && Date.parse(approval.expiresAt) < Date.now()) {
    return { ...approval, status: "expired" };
  }
  return approval;
}

export class ApprovalManager {
  constructor(private readonly controller: RuntimeController) {}

  async requestApproval(input: {
    action: string;
    reason: string;
    risk: Exclude<RiskLevel, "safe">;
    request?: Record<string, unknown>;
    workspaceId?: string;
  }): Promise<Approval> {
    const now = new Date();
    const approval: Approval = {
      id: id("appr"),
      clientId: "local-stdio",
      workspaceId: input.workspaceId,
      action: input.action,
      risk: input.risk,
      request: input.request ?? {},
      status: "pending",
      reason: input.reason,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 5 * 60_000).toISOString()
    };
    const state = await this.controller.store.read();
    state.approvals.push(approval);
    await this.controller.store.write(state);
    this.controller.logger.info("Approval requested", {
      approvalId: approval.id,
      action: approval.action,
      workspaceId: approval.workspaceId,
      risk: approval.risk
    });
    return approval;
  }

  async requireApprovalForRisk(input: {
    approvalId?: string;
    action: string;
    risk: RiskLevel;
    workspaceId?: string;
    request?: Record<string, unknown>;
    reason?: string;
  }): Promise<void> {
    if (!approvalRequiredForRisk(this.controller.config.approvalRiskThreshold, input.risk)) return;
    await this.assertApproved({
      approvalId: input.approvalId,
      action: input.action,
      risk: input.risk as Exclude<RiskLevel, "safe">,
      workspaceId: input.workspaceId,
      request: input.request ?? {},
      reason: input.reason
    });
  }

  async listApprovals(): Promise<Approval[]> {
    const state = await this.controller.store.read();
    return state.approvals.map(expireApprovalIfNeeded);
  }

  async approvalStatus(approvalId: string): Promise<Approval> {
    const state = await this.controller.store.read();
    const approval = state.approvals.find((item) => item.id === approvalId);
    if (!approval) throw new NotFoundError(`Approval not found: ${approvalId}`);
    return expireApprovalIfNeeded(approval);
  }

  async respondApproval(input: {
    approvalId: string;
    decision: "approved" | "denied";
    secret?: string;
  }): Promise<Approval> {
    if (!this.controller.config.approvalSecret || !input.secret ||
        !secretsMatch(input.secret, this.controller.config.approvalSecret)) {
      throw new PolicyDeniedError(
        "Approval password is not set for this runtime. Set it in Settings > Security in the local dashboard or set VYNODEA_APPROVAL_SECRET."
      );
    }
    const state = await this.controller.store.read();
    const approval = state.approvals.find((item) => item.id === input.approvalId);
    if (!approval) throw new NotFoundError(`Approval not found: ${input.approvalId}`);
    if (approval.status !== "pending") return approval;
    approval.status = input.decision;
    approval.resolvedAt = new Date().toISOString();
    await this.controller.store.write(state);
    this.controller.logger.info("Approval resolved", { approvalId: approval.id, decision: approval.status });
    return approval;
  }

  async assertApproved(input: {
    approvalId?: string;
    action: string;
    risk: Exclude<RiskLevel, "safe">;
    workspaceId?: string;
    request: Record<string, unknown>;
    reason?: string;
  }): Promise<void> {
    if (!input.approvalId) {
      const approval = await this.requestApproval({
        action: input.action,
        reason: input.reason ?? `${input.risk}-risk action`,
        risk: input.risk,
        workspaceId: input.workspaceId,
        request: input.request
      });
      throw new PolicyDeniedError(`Approval required for ${input.risk}-risk action. approvalId=${approval.id}`);
    }
    const approval = await this.approvalStatus(input.approvalId);
    if (approval.status !== "approved") {
      throw new PolicyDeniedError(`Approval ${input.approvalId} is ${approval.status}.`);
    }
    if (approval.action !== input.action || approval.workspaceId !== input.workspaceId) {
      throw new PolicyDeniedError("Approval does not match this action or workspace.");
    }
  }
}
