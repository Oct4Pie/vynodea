// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuditLogger } from "../../audit/auditLogger.js";
import { RuntimeController } from "../../runtime/runtimeController.js";
import { loadConfig } from "../../config.js";
import { RuntimeScope } from "../../policy/scopes.js";
import { PolicyDeniedError, type Workspace } from "@vynodea/shared";
import {
  registerTool,
  json,
  required,
  runtimeStatus
} from "../toolRegistry.js";

export function registerApprovalTools(
  server: McpServer,
  audit: AuditLogger,
  controller: RuntimeController,
  config: ReturnType<typeof loadConfig>,
  requireScope: (scope: RuntimeScope) => void,
  toolProfile: string
): void {
  registerTool(
    server,
    audit,
    "approval.manage",
    "Request, inspect, list, or respond to approvals for higher-risk runtime actions. Agents may request and check approvals, but responding requires the local approval secret so the model cannot approve its own risky action. Use approvalId returned here when retrying an action that requires approval.",
    {
      action: z.enum(["request", "list", "status", "respond"]).describe("Approval operation to perform."),
      approvalId: z.string().optional(),
      targetAction: z.string().optional().describe("Name of the action that needs approval, for example git.restore or network.set_policy."),
      decision: z.enum(["approved", "denied"]).optional(),
      secret: z.string().optional(),
      reason: z.string().optional(),
      risk: z.enum(["medium", "high", "blocked"]).default("high")
    },
    async (args) => {
      switch (args.action) {
        case "request":
          requireScope("approval:request");
          return json(await controller.requestApproval({ action: required(args.targetAction, "targetAction"), reason: required(args.reason, "reason"), risk: args.risk }));
        case "list":
          requireScope("approval:request");
          return json(await controller.listApprovals());
        case "status":
          requireScope("approval:request");
          return args.approvalId ? json(await controller.approvalStatus(args.approvalId)) : json({ enabled: true, respondRequiresSecret: true });
        case "respond":
          requireScope("approval:respond");
          return json(await controller.respondApproval({ approvalId: required(args.approvalId, "approvalId"), decision: required(args.decision, "decision") as "approved" | "denied", secret: args.secret }));
      }
      throw new PolicyDeniedError(`Unsupported approval.manage action: ${args.action}`);
    },
    (args) => (args.action === "respond" ? "high" : args.action === "request" ? "medium" : "safe")
  );

  registerTool(
    server,
    audit,
    "network.manage",
    "Inspect or update a workspace network policy. Pass workspaceId explicitly or attach this MCP session first. Policies are offline, deps, dev, and open; offline blocks outbound work, deps allows dependency installs, dev allows normal local development, and open is high risk. Prefer status before changing policy.",
    {
      action: z.enum(["status", "set_policy"]).describe("Network policy operation to perform."),
      workspaceId: z.string().optional(),
      policy: z.enum(["offline", "deps", "dev", "open"]).optional().describe("Target network policy for set_policy."),
      approvalId: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "status":
          requireScope("network:read");
          return json(await controller.networkStatus(args.workspaceId));
        case "set_policy":
          requireScope("network:write");
          return json(await controller.setNetworkPolicy({ workspaceId: args.workspaceId, policy: required(args.policy, "policy") as Workspace["networkPolicy"], approvalId: args.approvalId }));
      }
      throw new PolicyDeniedError(`Unsupported network.manage action: ${args.action}`);
    },
    (args) => (args.action === "set_policy" && args.policy === "open" ? "high" : args.action === "set_policy" ? "medium" : "safe")
  );

  registerTool(
    server,
    audit,
    "audit.list",
    "List recent audit log entries for tool calls. Use this to inspect what clients did, which tools ran, their risk classification, whether they succeeded, and any approval linkage. Results are bounded by limit to avoid flooding context.",
    {
      limit: z.number().int().min(1).max(500).default(100).describe("Maximum audit entries to return."),
      result: z.enum(["success", "error", "denied"]).optional(),
      risk: z.enum(["safe", "medium", "high", "blocked"]).optional(),
      tool: z.string().optional(),
      workspaceId: z.string().optional()
    },
    async (args) => {
      requireScope("audit:read");
      return json(await audit.list(args));
    }
  );

  registerTool(
    server,
    audit,
    "runtime.status",
    "Return local runtime subsystem status and capability flags. Use this at the start of a session to learn which subsystems are enabled, how container hardening is configured, and where runtime state is stored. This is read-only.",
    {},
    async () => runtimeStatus(config)
  );

  if (toolProfile !== "compact") {
    registerTool(
      server,
      audit,
      "approval.request",
      "Create an approval request for a high-risk action.",
      {
        action: z.string().min(1),
        reason: z.string().min(1),
        risk: z.enum(["medium", "high", "blocked"]).default("high")
      },
      async (args) => json(await controller.requestApproval({ action: args.action, reason: args.reason, risk: args.risk })),
      () => "medium"
    );

    registerTool(server, audit, "approval.list", "List approval requests.", {}, async () => json(await controller.listApprovals()));

    registerTool(
      server,
      audit,
      "approval.status",
      "Return approval subsystem or approval request status.",
      {
        approvalId: z.string().optional()
      },
      async (args) => {
        if (args.approvalId) return json(await controller.approvalStatus(args.approvalId));
        return json({
          enabled: true,
          respondRequiresSecret: true,
          message: "approval.respond requires VYNODEA_APPROVAL_SECRET. Actions that require approval must be rerun with an approved approvalId."
        });
      }
    );

    registerTool(
      server,
      audit,
      "approval.respond",
      "Approve or deny a pending approval request. Requires the local approval secret.",
      {
        approvalId: z.string().min(1),
        decision: z.enum(["approved", "denied"]),
        secret: z.string().optional()
      },
      async (args) => json(await controller.respondApproval(args)),
      () => "high"
    );

    registerTool(
      server,
      audit,
      "network.status",
      "Return a workspace network policy and runtime status. Pass workspaceId explicitly or attach this MCP session first.",
      { workspaceId: z.string().optional() },
      async (args) => json(await controller.networkStatus(args.workspaceId))
    );

    registerTool(
      server,
      audit,
      "network.set_policy",
      "Set a workspace network policy. Pass workspaceId explicitly or attach this MCP session first. The open policy is high risk and may require approval depending on the runtime approval policy.",
      {
        workspaceId: z.string().optional(),
        policy: z.enum(["offline", "deps", "dev", "open"]),
        approvalId: z.string().optional()
      },
      async (args) => json(await controller.setNetworkPolicy(args)),
      (args) => (args.policy === "open" ? "high" : "medium")
    );
  }
}
