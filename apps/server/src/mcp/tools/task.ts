// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuditLogger } from "../../audit/auditLogger.js";
import { RuntimeController } from "../../runtime/runtimeController.js";
import { RuntimeScope } from "../../policy/scopes.js";
import { PolicyDeniedError } from "@vynodea/shared";
import {
  registerTool,
  json,
  required
} from "../toolRegistry.js";

export function registerTaskTools(
  server: McpServer,
  audit: AuditLogger,
  controller: RuntimeController,
  requireScope: (scope: RuntimeScope) => void
): void {
  registerTool(
    server,
    audit,
    "task.manage",
    "Manage workspace-level tasks for tracking work. Tasks are stored per-workspace as todo/in_progress/done items visible in both the MCP session and the dashboard. Each task records the agent that created it, last updated it and owns it; claim marks a task in progress and makes you its owner so other agents see who works on it. Pass workspaceId explicitly or attach this MCP session first.",
    {
      action: z.enum(["create", "list", "update", "claim", "complete", "delete"]).describe("Task operation to perform."),
      workspaceId: z.string().optional(),
      taskId: z.string().optional(),
      title: z.string().min(1).max(500).optional(),
      description: z.string().max(5000).optional(),
      status: z.enum(["todo", "in_progress", "done"]).optional()
    },
    async (args) => {
      switch (args.action) {
        case "create":
          requireScope("workspace:start");
          return json(await controller.taskCreate({
            workspaceId: args.workspaceId,
            title: required(args.title, "title"),
            description: args.description,
            status: args.status
          }));
        case "list":
          requireScope("workspace:read");
          return json(await controller.taskList({
            workspaceId: args.workspaceId,
            status: args.status
          }));
        case "update":
          requireScope("workspace:start");
          return json(await controller.taskUpdate({
            workspaceId: args.workspaceId,
            taskId: required(args.taskId, "taskId"),
            title: args.title,
            description: args.description,
            status: args.status
          }));
        case "claim":
          requireScope("workspace:start");
          return json(await controller.taskClaim({ workspaceId: args.workspaceId, taskId: required(args.taskId, "taskId") }));
        case "complete":
          requireScope("workspace:start");
          return json(await controller.taskComplete({
            workspaceId: args.workspaceId,
            taskId: required(args.taskId, "taskId")
          }));
        case "delete":
          requireScope("workspace:start");
          return json(await controller.taskDelete({
            workspaceId: args.workspaceId,
            taskId: required(args.taskId, "taskId")
          }));
      }
      throw new PolicyDeniedError(`Unsupported task_manage action: ${args.action}`);
    },
    (args) => (args.action === "delete" ? "high" : "safe"),
    {
      create: ["title", "description", "status"],
      list: ["status"],
      update: ["taskId", "title", "description", "status"],
      claim: ["taskId"],
      complete: ["taskId"],
      delete: ["taskId"]
    }
  );
}
