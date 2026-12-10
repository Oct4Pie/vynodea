// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuditLogger } from "../../audit/auditLogger.js";
import { RuntimeController } from "../../runtime/runtimeController.js";
import { loadConfig } from "../../config.js";
import { RuntimeScope } from "../../policy/scopes.js";
import { auditResultSchema } from "@vynodea/shared";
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
    "approval.inspect",
    "List approvals or check one. When an action returns an approvalId, ask the user to approve it in the Vynodea dashboard, then retry the same call with that approvalId.",
    {
      action: z.enum(["list", "status"]).describe("Read operation to perform."),
      approvalId: z.string().optional()
    },
    async (args) => {
      requireScope("approval:request");
      if (args.action === "list") return json(await controller.listApprovals());
      return json(await controller.approvalStatus(required(args.approvalId, "approvalId")));
    },
    () => "safe",
    { list: [], status: ["approvalId"] }
  );

  registerTool(
    server,
    audit,
    "approval.manage",
    "Answer an approval. Only works if the user turned on agent responses during onboarding, and still needs the approval password.",
    {
      action: z.enum(["respond"]).describe("Approval operation to perform."),
      approvalId: z.string(),
      decision: z.enum(["approved", "denied"]),
      password: z.string()
    },
    async (args) => {
      requireScope("approval:respond");
      return json(await controller.respondApproval({ approvalId: args.approvalId, decision: args.decision, password: args.password }));
    },
    () => "high",
    { respond: ["approvalId", "decision", "password"] }
  );

  registerTool(
    server,
    audit,
    "network.inspect",
    "Show a workspace's network policy: offline or open. In full-access and bypass commands always have the network. Pass workspaceId explicitly or attach this MCP session first.",
    {
      action: z.enum(["status"]).default("status").describe("Read operation to perform."),
      workspaceId: z.string().optional()
    },
    async (args) => {
      requireScope("network:read");
      return json(await controller.networkStatus(args.workspaceId));
    },
    () => "safe",
    { status: [] }
  );

  registerTool(
    server,
    audit,
    "network.manage",
    "Set a workspace's network policy: offline or open. Turning it on waits for the user's approval. Pass workspaceId explicitly or attach this MCP session first.",
    {
      action: z.enum(["set_policy"]).describe("Network policy operation to perform."),
      workspaceId: z.string().optional(),
      policy: z.enum(["offline", "open"]).describe("Target network policy."),
      approvalId: z.string().optional()
    },
    async (args) => {
      requireScope("network:write");
      return json(await controller.setNetworkPolicy({ workspaceId: args.workspaceId, policy: args.policy, approvalId: args.approvalId }));
    },
    (args) => (args.policy === "open" ? "high" : "safe"),
    { set_policy: ["policy", "approvalId"] }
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
      return json(await controller.apps.visible(await audit.list(args), (entry) => entry.workspaceId));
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
