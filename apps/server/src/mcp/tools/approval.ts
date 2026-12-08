// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuditLogger } from "../../audit/auditLogger.js";
import { RuntimeController } from "../../runtime/runtimeController.js";
import { loadConfig } from "../../config.js";
import { RuntimeScope } from "../../policy/scopes.js";
import { PolicyDeniedError } from "@vynodea/shared";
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
      throw new PolicyDeniedError(`Unsupported approval.manage action: ${String(args.action)}`);
    },
    (args) => (args.action === "respond" ? "high" : "safe")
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
    async () => runtimeStatus(config)
  );

  if (toolProfile !== "compact") {
    registerTool(server, audit, "approval.list", "List approval requests.", {}, async () => json(await controller.listApprovals()));

    registerTool(
      server,
      audit,
      "approval.status",
      "Return the status of an approval request.",
      { approvalId: z.string().min(1) },
      async (args) => json(await controller.approvalStatus(args.approvalId))
    );

    registerTool(
      server,
      audit,
      "approval.respond",
      "Approve or deny a pending approval. Only allowed if the user enabled agent responses, and requires the approval password.",
      {
        approvalId: z.string().min(1),
        decision: z.enum(["approved", "denied"]),
        password: z.string().min(1)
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
