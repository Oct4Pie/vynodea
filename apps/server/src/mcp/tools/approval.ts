// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuditLogger } from "../../audit/auditLogger.js";
import { RuntimeController } from "../../runtime/runtimeController.js";
import { loadConfig } from "../../config.js";
import { RuntimeScope } from "../../policy/scopes.js";
import { PolicyDeniedError, auditResultSchema } from "@vynodea/shared";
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
  requireScope: (scope: RuntimeScope) => void
): void {
  registerTool(
    server,
    audit,
    "approval.manage",
    "List or inspect approvals for gated runtime actions. When an action returns an approvalId, ask the user to approve it in the Vynodea dashboard, then retry the same call with that approvalId. Responding is only possible if the user enabled agent responses during onboarding, and still requires the approval password.",
    {
      action: z.enum(["list", "status", "respond"]).describe("Approval operation to perform."),
      approvalId: z.string().optional(),
      decision: z.enum(["approved", "denied"]).optional(),
      password: z.string().optional()
    },
    async (args) => {
      switch (args.action) {
        case "list":
          requireScope("approval:request");
          return json(await controller.listApprovals());
        case "status":
          requireScope("approval:request");
          return json(await controller.approvalStatus(required(args.approvalId, "approvalId")));
        case "respond":
          requireScope("approval:respond");
          return json(await controller.respondApproval({ approvalId: required(args.approvalId, "approvalId"), decision: required(args.decision, "decision"), password: required(args.password, "password") }));
      }
      throw new PolicyDeniedError(`Unsupported approval_manage action: ${String(args.action)}`);
    },
    (args) => (args.action === "respond" ? "high" : "safe"),
    { list: [], status: ["approvalId"], respond: ["approvalId", "decision", "password"] }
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
          return json(await controller.setNetworkPolicy({ workspaceId: args.workspaceId, policy: required(args.policy, "policy"), approvalId: args.approvalId }));
      }
      throw new PolicyDeniedError(`Unsupported network_manage action: ${args.action}`);
    },
    (args) => (args.action === "set_policy" && args.policy === "open" ? "high" : args.action === "set_policy" ? "medium" : "safe"),
    { status: [], set_policy: ["policy", "approvalId"] }
  );

  registerTool(
    server,
    audit,
    "audit.list",
    "List recent audit log entries for tool calls. Use this to inspect what clients did, which tools ran, their risk classification, whether they succeeded, and any approval linkage. Results are bounded by limit to avoid flooding context.",
    {
      limit: z.number().int().min(1).max(500).default(100).describe("Maximum audit entries to return."),
      result: auditResultSchema.optional().describe("failed is a command that exited non-zero, timed_out one that was killed at its timeout, error any other tool failure."),
      risk: z.enum(["safe", "medium", "high", "blocked"]).optional(),
      tool: z.string().optional().describe("Tool name filter, for example browser_manage."),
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
    async () => runtimeStatus(config, controller)
  );
}
