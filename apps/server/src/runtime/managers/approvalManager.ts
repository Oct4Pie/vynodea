// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import {
  APPROVAL_ACTIONS,
  approvalCategoryLabels,
  decideApproval,
  describeApproval,
  type Approval,
  type ApprovalAction,
  type JsonObject,
  type JsonValue,
  type RiskLevel,
  NotFoundError,
  PolicyDeniedError
} from "@vynodea/shared";
import type { RuntimeController } from "../runtimeController.js";
import { currentActor, noteBypass, noteMatchedRule, runAsOperator } from "../actorContext.js";
import { bypassActive, runtimeBypassGrant } from "../../policy/permissions.js";
import { assertApprovalPassword, loadApprovalSettings } from "../../policy/approvalSettings.js";
import { id } from "../helpers/sharedHelpers.js";
import { dashboardUrl, notificationsOn, notify, openUrl } from "../notify.js";

export interface ApprovalGate {
  approvalId?: string;
  action: ApprovalAction;
  risk: RiskLevel;
  workspaceId?: string;
  request: JsonObject;
  reason?: string;
  // Set when a permission rule or the workspace approval mode asks. A blocked category still blocks.
  force?: boolean;
  rule?: string;
}

// These change settings that stay after bypass ends, so they still ask during bypass.
const OUTLIVES_BYPASS = new Set<ApprovalAction>([
  "workspace.openFolder",
  "workspace.setPermissionMode",
  "workspace.setApprovalMode",
  "workspace.setAccessDirs",
  "workspace.setNetworkPolicy"
]);

export class ApprovalManager {
  constructor(private readonly controller: RuntimeController) {}

  async gate(input: ApprovalGate): Promise<void> {
    const actor = currentActor();
    if (input.rule) noteMatchedRule(input.rule);
    if (actor.kind === "operator" || (input.risk === "safe" && !input.force)) return;
    if (!OUTLIVES_BYPASS.has(input.action) && await this.bypassed(input.workspaceId)) {
      noteBypass();
      return;
    }
    await this.controller.bypass.integrity();
    const settings = loadApprovalSettings(this.controller.config);
    const policyDecision = decideApproval(settings.policy, input.action, input.risk === "safe" ? "medium" : input.risk);
    const decision = input.force && policyDecision === "allow" ? "ask" : policyDecision;
    if (decision === "allow") return;
    const category = approvalCategoryLabels[APPROVAL_ACTIONS[input.action]].label;
    if (decision === "deny") {
      throw new PolicyDeniedError(`${category} are blocked by the approval policy on this runtime.`);
    }
    const requestHash = hashRequest(input);
    if (!input.approvalId) {
      const risk = input.risk === "safe" ? "medium" : input.risk;
      const approval = await this.create({ ...input, risk, requestHash, clientId: actor.clientId, sessionId: actor.sessionId }, settings.policy.expiryMinutes);
      const ruleNote = input.rule ? ` Rule: ${input.rule}.` : "";
      const hint = settings.tampered ? "The user must run `vynodea onboard` before it can be approved." : "Approve it in the Vynodea dashboard or with `vynodea approvals`.";
      throw new PolicyDeniedError(`Approval required (${category}). approvalId=${approval.id}.${ruleNote} ${hint} Then retry with the same arguments and approvalId.`);
    }
    await this.consume(input.approvalId, input.action, input.workspaceId, requestHash);
  }

  private async bypassed(workspaceId: string | undefined): Promise<boolean> {
    if (runtimeBypassGrant()) return true;
    if (!workspaceId) return false;
    const workspace = (await this.controller.store.read()).workspaces.find((item) => item.id === workspaceId);
    return Boolean(workspace && bypassActive(workspace));
  }

  async listApprovals(): Promise<Approval[]> {
    const state = await this.controller.store.read();
    const now = Date.now();
    return state.approvals.map((approval) => withExpiry(approval, now));
  }

  async approvalStatus(approvalId: string): Promise<Approval> {
    const approval = (await this.listApprovals()).find((item) => item.id === approvalId);
    if (!approval) throw new NotFoundError(`Approval not found: ${approvalId}`);
    return approval;
  }

  async respondApproval(input: { approvalId: string; decision: "approved" | "denied"; password?: string; allowRoot?: boolean }): Promise<Approval> {
    const actor = currentActor();
    const settings = loadApprovalSettings(this.controller.config);
    // Agents always need the password, so without one they can never answer.
    if (actor.kind === "agent" && !(settings.policy.agentsMayRespond && settings.passwordSet)) {
      throw new PolicyDeniedError("Agents cannot respond to approvals on this runtime.");
    }
    assertApprovalPassword(this.controller.config, input.password);
    const state = await this.controller.store.read();
    const approval = state.approvals.find((item) => item.id === input.approvalId);
    if (!approval) throw new NotFoundError(`Approval not found: ${input.approvalId}`);
    const current = withExpiry(approval, Date.now());
    if (current.status !== "pending") throw new PolicyDeniedError(`Approval ${approval.id} is ${current.status}.`);
    const now = new Date();
    approval.status = input.decision;
    approval.resolvedAt = now.toISOString();
    approval.resolvedBy = actor.kind;
    approval.expiresAt = new Date(now.getTime() + settings.policy.expiryMinutes * 60_000).toISOString();
    await this.controller.store.write(state);
    const folder = approval.request.path;
    if (input.allowRoot && approval.status === "approved" && approval.action === "workspace.openFolder" && typeof folder === "string") {
      await this.controller.permissions.addAllowedRoot(folder);
    }
    this.controller.logger.info("Approval resolved", { approvalId: approval.id, decision: approval.status, by: actor.kind });
    return approval;
  }

  private async create(input: ApprovalGate & { risk: Exclude<RiskLevel, "safe">; requestHash: string; clientId?: string; sessionId?: string }, expiryMinutes: number): Promise<Approval> {
    const now = new Date();
    const state = await this.controller.store.read();
    const existing = state.approvals.find((item) => item.requestHash === input.requestHash && item.sessionId === input.sessionId && withExpiry(item, now.getTime()).status === "pending");
    if (existing) return existing;
    const approval: Approval = {
      id: id("appr"),
      clientId: input.clientId ?? "mcp",
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      action: input.action,
      risk: input.risk,
      request: input.request,
      requestHash: input.requestHash,
      status: "pending",
      reason: input.reason ?? `${input.risk}-risk ${input.action}`,
      rule: input.rule,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + expiryMinutes * 60_000).toISOString()
    };
    state.approvals.push(approval);
    await this.controller.store.write(state);
    this.controller.logger.info("Approval requested", { approvalId: approval.id, action: approval.action, workspaceId: approval.workspaceId, risk: approval.risk });
    await this.notifyPending(approval, state.workspaces.find((item) => item.id === approval.workspaceId)?.name).catch(() => undefined);
    return approval;
  }

  // One desktop notification per new approval, so a waiting agent isn't forgotten. Clicking it opens the
  // approvals page. Approve and Deny buttons only show when no password is set (a click can't prove one)
  // and the whole request fits in the notification, so nothing is approved unseen.
  private async notifyPending(approval: Approval, workspaceName: string | undefined): Promise<void> {
    const { dataDir } = this.controller.config;
    if (!(await notificationsOn(dataDir))) return;
    const actor = currentActor();
    const agentId = actor.kind === "agent" ? actor.agentId : undefined;
    const clientName = agentId ? (await this.controller.store.listAgents()).find((item) => item.id === agentId)?.clientName : undefined;
    const who = clientName ?? agentId;
    const where = workspaceName ? `workspace ${workspaceName}` : undefined;
    const first = who && where ? `${who} in ${where}` : who ?? (where && `In ${where}`);
    const what = describeApproval(approval);
    const fits = what.length <= 120;
    const detail = fits ? what : `${what.slice(0, 117)}...`;
    const settings = loadApprovalSettings(this.controller.config);
    const buttons = fits && !settings.passwordSet && !settings.tampered;
    const url = `${await dashboardUrl(dataDir)}/#approvals`;
    const expiresIn = Math.max(60, Math.round((Date.parse(approval.expiresAt) - Date.now()) / 1000) || 600);
    notify(
      {
        title: "Vynodea: approval needed",
        body: first ? `${first}\n${detail}` : detail,
        url,
        ...(buttons ? { actions: ["Approve", "Deny"], timeoutSeconds: Math.min(expiresIn, 3600) } : {})
      },
      (choice) => {
        if (choice === "open") return openUrl(url);
        if (choice !== "Approve" && choice !== "Deny") return;
        const decision = choice === "Approve" ? "approved" : "denied";
        void runAsOperator(() => this.respondApproval({ approvalId: approval.id, decision }))
          .then(() => this.controller.logger.info("Approval answered from a notification", { approvalId: approval.id, decision }))
          .catch((error: unknown) => this.controller.logger.warn("Could not answer approval from a notification", { approvalId: approval.id, error: String(error) }));
      }
    );
  }

  private async consume(approvalId: string, action: ApprovalAction, workspaceId: string | undefined, requestHash: string): Promise<void> {
    const state = await this.controller.store.read();
    const approval = state.approvals.find((item) => item.id === approvalId);
    if (!approval) throw new NotFoundError(`Approval not found: ${approvalId}`);
    const current = withExpiry(approval, Date.now());
    if (current.status !== "approved") throw new PolicyDeniedError(`Approval ${approvalId} is ${current.status}.`);
    if (approval.action !== action || approval.workspaceId !== workspaceId || approval.requestHash !== requestHash) {
      throw new PolicyDeniedError(`Approval ${approvalId} was granted for a different request.`);
    }
    if (!(await this.controller.store.useApproval(approvalId))) throw new PolicyDeniedError(`Approval ${approvalId} is used.`);
  }
}

function withExpiry(approval: Approval, now: number): Approval {
  if ((approval.status === "pending" || approval.status === "approved") && Date.parse(approval.expiresAt) < now) {
    return { ...approval, status: "expired" };
  }
  return approval;
}

function hashRequest(input: Pick<ApprovalGate, "action" | "workspaceId" | "request">): string {
  return createHash("sha256").update(canonicalJson({ action: input.action, workspaceId: input.workspaceId ?? null, request: input.request })).digest("hex");
}

function canonicalJson(value: JsonValue | undefined): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}
